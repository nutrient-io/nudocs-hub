import { useQuery } from "@tanstack/react-query";
import { errorMessage } from "../../api/client";
import type {
  AnnotationStateSource,
  ComparedAnnotation,
  Item,
  Version,
  VersionComparison,
} from "../../api/types";
import { api } from "../../app/api";
import { ModalShell } from "../../components/ModalShell";
import { ProgressSpinner } from "../../components/ui";
import styles from "./ItemPage.module.css";

/** Instant JSON annotation types in words. */
const TYPE_WORDS: Record<string, string> = {
  "pspdfkit/ink": "Drawing",
  "pspdfkit/text": "Text",
  "pspdfkit/note": "Note",
  "pspdfkit/markup/highlight": "Highlight",
  "pspdfkit/markup/underline": "Underline",
  "pspdfkit/markup/strikeout": "Strikeout",
  "pspdfkit/markup/squiggly": "Squiggle",
  "pspdfkit/shape/line": "Line",
  "pspdfkit/shape/rectangle": "Rectangle",
  "pspdfkit/shape/ellipse": "Ellipse",
  "pspdfkit/shape/polygon": "Polygon",
  "pspdfkit/shape/polyline": "Polyline",
  "pspdfkit/image": "Image",
  "pspdfkit/stamp": "Stamp",
  "pspdfkit/widget": "Form field",
};

const SOURCE_WORDS: Record<AnnotationStateSource, string> = {
  saved: "saved with the version",
  working_copy: "recorded when “Edit markup” was opened on it",
  viewer_copy: "read from the PDF viewer's copy",
  not_recorded: "not recorded",
  unavailable: "could not be read right now",
};

/** "version 1 and version 2" for the sides with this source. */
const versionsWith = (c: VersionComparison, source: AnnotationStateSource) =>
  [c.from, c.to]
    .filter((s) => s.source === source)
    .map((s) => `version ${s.number}`)
    .join(" and ");

/**
 * A form value as text. This hub sends text or null; an older hub, during a rolling deploy, sent
 * values as they were (a list for a multiselect, an object), which React would run together or
 * refuse. Anything that is not text is shown as JSON, cut to 200 characters like the hub does.
 */
const valueText = (v: unknown): string =>
  v === null || v === undefined
    ? ""
    : typeof v === "string"
      ? v
      : (JSON.stringify(v) ?? String(v)).slice(0, 200);

function Mark({ a, fields }: { a: ComparedAnnotation; fields?: string[] }) {
  return (
    <li data-testid="compare-mark">
      <strong>{TYPE_WORDS[a.type] ?? a.type}</strong>
      {a.page_index !== null ? ` on page ${a.page_index + 1}` : ""}
      {a.creator_name ? ` by ${a.creator_name}` : ""}
      {a.text ? <>: “{a.text}”</> : null}
      {fields && fields.length > 0 ? (
        <span className={styles.muted}> (changed: {fields.join(", ")})</span>
      ) : null}
    </li>
  );
}

/**
 * What changed in a PDF's markup between two versions: marks added, removed and changed,
 * and form values. Annotation text is shown as plain text, like comments.
 */
export function CompareDialog({
  item,
  from,
  to,
  onClose,
}: {
  item: Item;
  from: Version;
  to: Version;
  onClose: () => void;
}) {
  // Not cached across opens: each comparison is an audited read.
  const q = useQuery({
    queryKey: ["compare", item.id, from.id, to.id],
    queryFn: ({ signal }) => api.compare(item.id, from.id, to.id, signal),
    gcTime: 0,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  const c = q.data;
  return (
    <ModalShell
      isOpen
      onClose={onClose}
      size="lg"
      title={`Markup changes from version ${from.number} to version ${to.number}`}
      data-testid="compare-dialog"
    >
      {q.isPending ? <ProgressSpinner aria-label="Comparing the versions" size="md" /> : null}
      {q.isError ? <p role="alert">{errorMessage(q.error)}</p> : null}
      {c && !c.comparable && versionsWith(c, "unavailable") ? (
        <p role="alert" data-testid="compare-unavailable">
          The markup of {versionsWith(c, "unavailable")} could not be read right now, so the two cannot be
          compared. Try again in a moment.
        </p>
      ) : null}
      {c && !c.comparable && versionsWith(c, "not_recorded") ? (
        <p data-testid="compare-not-recorded">
          The markup of {versionsWith(c, "not_recorded")} was not recorded, so the two cannot be compared. The
          browser’s read-only PDF preview does not record markup.
        </p>
      ) : null}
      {c?.comparable ? (
        <div className={styles.compare} data-testid="compare-result">
          <p className={styles.muted}>
            Version {c.from.number}: {SOURCE_WORDS[c.from.source] ?? c.from.source}. Version {c.to.number}:{" "}
            {SOURCE_WORDS[c.to.source] ?? c.to.source}. Page text is not compared.
          </p>
          {c.matched_by_content ? (
            <p data-testid="compare-matched-by-content">
              {c.matched_by_content === 1 ? "1 mark has" : `${c.matched_by_content} marks have`} no name, and
              the two versions' markup was read from two different copies of the PDF, so{" "}
              {c.matched_by_content === 1 ? "it was" : "they were"} matched by content. A mark of this kind
              that was also changed is listed as removed and added.
            </p>
          ) : null}
          {c.added.length + c.removed.length + c.changed.length + c.form_fields.length === 0 ? (
            <p data-testid="compare-none">No markup changed ({c.unchanged} marks the same).</p>
          ) : null}
          {c.added.length > 0 ? (
            <section>
              <h3>Added ({c.added.length})</h3>
              <ul>
                {c.added.map((a, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: unnamed marks share a name ""; the list never reorders.
                  <Mark key={`a-${i}`} a={a} />
                ))}
              </ul>
            </section>
          ) : null}
          {c.removed.length > 0 ? (
            <section>
              <h3>Removed ({c.removed.length})</h3>
              <ul>
                {c.removed.map((a, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: unnamed marks share a name ""; the list never reorders.
                  <Mark key={`r-${i}`} a={a} />
                ))}
              </ul>
            </section>
          ) : null}
          {c.changed.length > 0 ? (
            <section>
              <h3>Changed ({c.changed.length})</h3>
              <ul>
                {c.changed.map((a, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: unnamed marks share a name ""; the list never reorders.
                  <Mark key={`c-${i}`} a={a} fields={a.fields} />
                ))}
              </ul>
            </section>
          ) : null}
          {c.form_fields.length > 0 ? (
            <section>
              <h3>Form fields ({c.form_fields.length})</h3>
              <ul>
                {c.form_fields.map((f, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: names are cut, so two can be equal; the list never reorders.
                  <li key={i}>
                    <strong>{f.name}</strong>: “{valueText(f.from)}” → “{valueText(f.to)}”
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {c.omitted > 0 ? <p className={styles.muted}>{c.omitted} more changes are not listed.</p> : null}
        </div>
      ) : null}
    </ModalShell>
  );
}
