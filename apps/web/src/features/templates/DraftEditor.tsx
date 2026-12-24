import { useState } from "react";
import { ActionButton, TextInput } from "../../components/ui";
import { type DraftFields, draftError } from "./draft";
import styles from "./TemplateDialog.module.css";

export function DraftEditor({
  fields,
  change,
  resubmitting,
  onPreview,
  unchanged,
  preserving = false,
  designIssue,
  busy,
}: {
  fields: DraftFields;
  change: (fields: DraftFields) => void;
  resubmitting: boolean;
  onPreview: () => void;
  unchanged: boolean;
  preserving?: boolean;
  designIssue?: string | null;
  busy: boolean;
}) {
  const [tried, setTried] = useState(false);
  const error = draftError(fields, preserving) || designIssue;
  const edit = (patch: Partial<DraftFields>) => change({ ...fields, ...patch });
  const field = (
    key: Exclude<keyof DraftFields, "inputs" | "layout">,
    label: string,
    maxLength: number,
    placeholder?: string,
  ) => (
    <TextInput
      label={label}
      autoComplete="off"
      placeholder={placeholder}
      isDisabled={busy || (resubmitting && key === "slug")}
      value={fields[key]}
      onChange={(value) => edit({ [key]: value.slice(0, maxLength) })}
    />
  );
  return (
    <>
      <div className={styles.pair}>
        {field("title", "Template title", 100)}
        {field("slug", "Gallery slug", 64)}
        {field("creatorId", "Creator ID", 64, "studio-name")}
        {field("displayName", "Public credit", 64, "Studio name")}
      </div>
      {field("goal", "Question to answer", 2000)}
      {!preserving && (
        <fieldset className={styles.editor} disabled={busy}>
          <legend>Fictional inputs</legend>
          <div className={styles.options}>
            {(["table", "controls", "summary"] as const).map((layout) => (
              <button
                key={layout}
                type="button"
                onClick={() => edit({ layout })}
                aria-pressed={fields.layout === layout}
              >
                {{ table: "Table", controls: "Controls", summary: "Summary" }[layout]}
              </button>
            ))}
          </div>
          {fields.inputs.map((row, i) => {
            const update = (patch: Partial<typeof row>) =>
              edit({
                inputs: fields.inputs.map((other, index) => (index === i ? { ...row, ...patch } : other)),
              });
            const slot = `Input ${i + 1}`;
            return (
              <div className={styles.row} key={slot}>
                <TextInput
                  label={slot}
                  value={row.label}
                  autoComplete="off"
                  onChange={(label) => update({ label: label.slice(0, 40) })}
                />
                <label className={styles.number}>
                  Value
                  <input
                    aria-label={`${slot} value`}
                    type="number"
                    min={0}
                    max={1000}
                    step={1}
                    value={Number.isNaN(row.value) ? "" : row.value}
                    onChange={(event) => update({ value: event.target.valueAsNumber })}
                  />
                </label>
                <ActionButton
                  label="Remove"
                  size="sm"
                  variant="tertiary"
                  aria-label={`Remove ${slot}`}
                  isDisabled={fields.inputs.length <= 2}
                  onPress={() => edit({ inputs: fields.inputs.filter((_, index) => i !== index) })}
                />
              </div>
            );
          })}
          <div className={styles.actions}>
            <ActionButton
              size="sm"
              label="Add input"
              isDisabled={fields.inputs.length >= 5}
              onPress={() => edit({ inputs: [...fields.inputs, { label: "", value: 0 }] })}
            />
            <span>Use two to five whole numbers from 0 to 1,000.</span>
          </div>
        </fieldset>
      )}
      {field("exampleBrief", "Example brief", 2000)}
      {field("customization", "Customization instructions", 2000)}
      {field("version", "Release version", 32)}
      {tried && error ? (
        <p role="alert" className={styles.alert}>
          {error}
        </p>
      ) : null}
      <div className={styles.actions}>
        <ActionButton
          label={busy ? "Preparing…" : "Review four files"}
          isDisabled={busy || unchanged}
          variant="primary"
          onPress={() => {
            setTried(true);
            if (!error) onPreview();
          }}
        />
        <span>Nothing leaves this tab until you submit or download.</span>
      </div>
    </>
  );
}
