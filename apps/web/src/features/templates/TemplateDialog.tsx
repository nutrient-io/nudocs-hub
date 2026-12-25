import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { errorMessage } from "../../api/client";
import { api, getSessionGeneration } from "../../app/api";
import { useSignedIn } from "../../app/session";
import { ModalShell } from "../../components/ModalShell";
import { ActionButton } from "../../components/ui";
import { DesignFields } from "./DesignFields";
import { DraftEditor } from "./DraftEditor";
import type { Design, Variable } from "./design";
import { buildTemplate, createDraft, type DraftFields, restoreDraft, type TemplateFiles } from "./draft";
import { LicensedTemplates } from "./LicensedTemplates";
import { type Detail, type Source, type Submission, templateQueue } from "./queue";
import { ReviewedTemplates } from "./ReviewedTemplates";
import styles from "./TemplateDialog.module.css";
import { PackageFiles } from "./TemplateFiles";

type Draft = {
  sourceHtml?: string;
  design?: Design;
  previousValues?: Variable[];
  inspected?: boolean;
  alternate?: DraftFields;
  savedDesign?: Design;
  fields: DraftFields;
  excluded?: ReturnType<typeof createDraft>["excluded"];
  previous?: Submission;
  original?: DraftFields;
};
type Screen =
  | { kind: "home"; review: boolean }
  | { kind: "loading" }
  | { kind: "edit"; draft: Draft }
  | { kind: "preview"; draft: Draft; files: TemplateFiles }
  | { kind: "detail"; detail: Detail; review: boolean };

const labels = {
  pending: "Pending review",
  "changes-requested": "Changes requested",
  rejected: "Rejected",
  approved: "Approved for handoff",
  published: "Published",
};
const titles = {
  home: "Templates",
  loading: "Prepare a private draft",
  edit: "Edit private draft",
  preview: "Review your submission",
  detail: "Submission details",
};
const home = { kind: "home", review: false } as const;

function Summary({ item }: { item: Submission }) {
  return (
    <div className={styles.summary}>
      <strong>{labels[item.status]}</strong>
      <p>
        {item.slug} · v{item.version}
      </p>
      {item.reason ? <p>{item.reason}</p> : null}
      {item.status === "pending" && (
        <p>Only this Hub’s reviewers and you can see this submission. It has not been published.</p>
      )}
      {item.status === "approved" && (
        <p>Approved by your Hub. A maintainer must still arrange a separate gallery release.</p>
      )}
      {item.status === "published" && <p>A reviewer recorded publication separately.</p>}
    </div>
  );
}

function Changes({ draft }: { draft: Draft }) {
  const { previous, excluded, fields, original } = draft;
  if (draft.design && !previous) return null;
  if (previous && original) {
    const labels = {
      title: "Title",
      slug: "Slug",
      layout: "Layout",
      creatorId: "Creator ID",
      displayName: "Credit",
      goal: "Question",
      version: "Version",
      exampleBrief: "Brief",
      customization: "Instructions",
    };
    const changes = (Object.keys(labels) as (keyof typeof labels)[]).flatMap((key) =>
      fields[key] === original[key] ? [] : [{ key: labels[key], before: original[key], after: fields[key] }],
    );
    const formatInput = (row: DraftFields["inputs"][number] | undefined) =>
      row ? `${row.label} · ${row.value}` : "None";
    if (draft.design && draft.previousValues) {
      const description = (all: Variable[], v: Variable) =>
        `${v.name} · ${v.linked === undefined ? v.value : all[v.linked]?.name}`;
      for (const [index, variable] of draft.design.variables.entries()) {
        const prior = draft.previousValues[index];
        if (!prior) continue;
        const before = description(draft.previousValues, prior);
        const after = description(draft.design.variables, variable);
        if (before !== after) changes.push({ key: `Field ${index + 1}`, before, after });
      }
    }
    for (let i = 0; i < Math.max(fields.inputs.length, original.inputs.length); i++) {
      const before = formatInput(original.inputs[i]);
      const after = formatInput(fields.inputs[i]);
      if (before !== after) changes.push({ key: `Input ${i + 1}`, before, after });
    }
    return (
      <>
        <Summary item={previous} />
        {changes.length ? (
          <div className={styles.summary}>
            <strong>Changes since review</strong>
            {changes.map((c) => (
              <p key={c.key}>
                <strong>{c.key}</strong>
                <br />
                <span>
                  {c.before} → {c.after}
                </span>
              </p>
            ))}
          </div>
        ) : (
          <p>Change at least one field before resubmitting.</p>
        )}
      </>
    );
  }
  return (
    <div className={styles.summary}>
      <strong>Rebuilt with fictional data</strong>
      <p>
        Only the general layout and number of inputs guided this example. All original text, styles, scripts
        and data were discarded. Your source stays unchanged.
      </p>
      {excluded ? (
        <details>
          <summary>What was left out?</summary>
          <p>
            Approximate matches in the source. These counts cannot confirm that your edits are safe to share.
          </p>
          <ul>
            {Object.entries(excluded).map(([key, count]) => (
              <li key={key}>
                {key} · {count}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

function Confirm({ busy, enabled, send }: { busy: boolean; enabled: boolean; send: () => void }) {
  const [checked, setChecked] = useState(false);
  const [rights, setRights] = useState(false);
  return (
    <div className={styles.confirm}>
      <strong>Before submitting</strong>
      <p>
        Check all four files, including your edits and credit, for private names, links, numbers and other
        identifying details. If unsure, go back and replace them.
      </p>
      <label>
        <input
          type="checkbox"
          disabled={busy}
          checked={checked}
          onChange={(e) => setChecked(e.target.checked)}
        />
        I inspected the four proposed files and resolved all privacy concerns.
      </label>
      <label>
        <input
          type="checkbox"
          disabled={busy}
          checked={rights}
          onChange={(e) => setRights(e.target.checked)}
        />
        I can distribute this fictional example under Apache 2.0 and consent to the public credit shown.
      </label>
      {enabled ? (
        <>
          <p>
            Send these files to your Hub’s private review inbox. This does not create a public GitHub pull
            request or publish a gallery listing.
          </p>
          <ActionButton
            label={busy ? "Submitting…" : "Submit for review"}
            variant="primary"
            isDisabled={!rights || !checked || busy}
            onPress={send}
          />
        </>
      ) : (
        <p>
          No independent reviewer is available on this Hub. Ask an administrator to configure one, or download
          the files and follow the{" "}
          <a
            href="https://github.com/nutrient-io/nudocs-hub/blob/main/docs/TEMPLATE-SUBMISSIONS.md"
            target="_blank"
            rel="noopener noreferrer"
          >
            contribution guide
          </a>
          . A pull request is public.
        </p>
      )}
    </div>
  );
}

export function TemplateDialog({ source, onClose }: { source?: Source; onClose: () => void }) {
  const { user, config } = useSignedIn();
  const queue = useMemo(() => templateQueue(user.id), [user.id]);
  const [screen, setScreen] = useState<Screen>(source ? { kind: "loading" } : home);
  const features = useQuery({
    queryKey: ["template-review-access", user.id],
    queryFn: () => api.getOrgFeatures(),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const [rows, setRows] = useState<Submission[]>();
  const [busy, setBusy] = useState(false);
  const guard = useRef(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState("");
  const item = source?.item_id;
  const version = source?.version_id;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!item || !version) return;
    const controller = new AbortController();
    void queue
      .source(item, version, controller.signal)
      .then(({ html }) => {
        if (!controller.signal.aborted)
          setScreen({ kind: "edit", draft: { ...createDraft(html), sourceHtml: html } });
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(errorMessage(err));
      });
    return () => controller.abort();
  }, [queue, item, version]);
  const listMode = screen.kind === "home" ? screen.review : null;
  useEffect(() => {
    if (listMode === null) return;
    const controller = new AbortController();
    void queue
      .list(listMode, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setRows(data.submissions);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(errorMessage(err));
      });
    return () => controller.abort();
  }, [queue, listMode]);
  const run = async (task: () => Promise<Screen>) => {
    if (guard.current) return;
    guard.current = true;
    setBusy(true);
    setError("");
    const generation = getSessionGeneration();
    try {
      const next = await task();
      if (generation === getSessionGeneration()) {
        setReceipt("");
        setRows(undefined);
        setScreen(next);
        heading.current?.focus();
      }
    } catch (err) {
      if (generation === getSessionGeneration()) setError(errorMessage(err));
    } finally {
      guard.current = false;
      setBusy(false);
    }
  };
  return (
    <ModalShell
      isOpen
      title={titles[screen.kind]}
      size={(screen.kind === "edit" || screen.kind === "preview") && screen.draft.design ? "content" : "lg"}
      onClose={onClose}
      isDismissable={!busy}
      data-testid="template-dialog"
    >
      <div
        className={styles.content}
        data-design={(screen.kind === "edit" || screen.kind === "preview") && !!screen.draft.design}
      >
        <h3 className={styles.phase} tabIndex={-1} ref={heading}>
          {
            {
              home: "Create or review",
              loading: "Preparing a fictional example",
              edit: "1 of 2 · Private in this tab",
              preview: "2 of 2 · Exact files",
              detail: "Review history",
            }[screen.kind]
          }
        </h3>
        {screen.kind === "loading" && !error ? <p role="status">Reading the selected version…</p> : null}
        {screen.kind === "home" ? (
          <>
            {config.licensed_templates && !screen.review ? (
              <LicensedTemplates onClose={onClose} busy={busy} setBusy={setBusy} />
            ) : null}
            {config.template_catalog && !screen.review ? (
              <ReviewedTemplates onClose={onClose} busy={busy} setBusy={setBusy} />
            ) : null}
            {!screen.review ? (
              <section className={styles.summary}>
                <strong>Start with an HTML file</strong>
                <p>
                  Keep a supported design or rebuild a fictional example from a file you control. The original
                  stays on this device. Closing the draft discards your edits.
                </p>
                <input
                  aria-label="Choose HTML file"
                  type="file"
                  accept=".html,.htm,text/html"
                  disabled={busy}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file)
                      void run(async () => {
                        if (!/\.html?$/i.test(file.name) || !file.size || file.size > 2097152)
                          throw new Error("Choose a nonempty HTML file up to 2 MiB.");
                        const html = await file.text();
                        if (!/<[a-z][^>]*>/i.test(html))
                          throw new Error("This file does not look like HTML.");
                        return { kind: "edit", draft: { ...createDraft(html), sourceHtml: html } };
                      });
                  }}
                />
              </section>
            ) : null}
            <div className={styles.actions}>
              <strong>{screen.review ? "Review inbox" : "My submissions"}</strong>
              {features.data?.can_review_templates ? (
                <ActionButton
                  label={screen.review ? "My submissions" : "Review inbox"}
                  isDisabled={busy}
                  size="sm"
                  onPress={() => void run(async () => ({ ...home, review: !screen.review }))}
                />
              ) : null}
            </div>
            {rows?.length === 0 ? <p>No submissions yet.</p> : null}
            {rows?.map((row) => (
              <button
                type="button"
                key={row.id}
                className={styles.entry}
                disabled={busy}
                onClick={() =>
                  void run(async () => ({
                    kind: "detail",
                    review: screen.review,
                    detail: await queue.get(screen.review, row.id),
                  }))
                }
              >
                <span>
                  {row.slug} · v{row.version}
                </span>
                <strong>{labels[row.status]}</strong>
              </button>
            ))}
          </>
        ) : null}
        {screen.kind === "edit" ? (
          <>
            {screen.draft.sourceHtml && (
              <div className={styles.options}>
                <button
                  type="button"
                  aria-pressed={!screen.draft.design}
                  disabled={busy}
                  onClick={() => {
                    if (screen.draft.design) {
                      const { alternate, fields, ...rest } = screen.draft;
                      setScreen({
                        kind: "edit",
                        draft: {
                          ...rest,
                          savedDesign: screen.draft.design,
                          alternate: fields,
                          design: undefined,
                          fields: alternate ?? createDraft(rest.sourceHtml ?? "").fields,
                          inspected: false,
                        },
                      });
                      setError("");
                    }
                  }}
                >
                  Fictional rebuild
                </button>
                <button
                  type="button"
                  aria-pressed={!!screen.draft.design}
                  disabled={busy}
                  onClick={() => {
                    if (!screen.draft.design)
                      void run(async () => {
                        const { convertDesign, createDesignFields } = await import("./design");
                        const design =
                          screen.draft.savedDesign ?? convertDesign(screen.draft.sourceHtml ?? "");
                        const { creatorId, displayName } = screen.draft.fields;
                        return {
                          kind: "edit",
                          draft: {
                            ...screen.draft,
                            design,
                            alternate: screen.draft.fields,
                            savedDesign: undefined,
                            fields: screen.draft.alternate ?? {
                              ...createDesignFields(),
                              creatorId,
                              displayName,
                            },
                            inspected: false,
                          },
                        };
                      });
                  }}
                >
                  Keep my design
                </button>
              </div>
            )}
            <Changes draft={screen.draft} />
            {screen.draft.design && (
              <DesignFields
                design={screen.draft.design}
                busy={busy}
                title={screen.draft.fields.title}
                change={(variables) => {
                  if (screen.draft.design)
                    setScreen({
                      ...screen,
                      draft: {
                        ...screen.draft,
                        design: { ...screen.draft.design, variables },
                        inspected: false,
                      },
                    });
                  setError("");
                }}
                reviewed={screen.draft.inspected}
                confirm={(inspected) => setScreen({ ...screen, draft: { ...screen.draft, inspected } })}
              />
            )}
            <DraftEditor
              fields={screen.draft.fields}
              preserving={!!screen.draft.design}
              designIssue={
                screen.draft.design
                  ? screen.draft.design.validate(screen.draft.design.variables) ||
                    (!screen.draft.inspected
                      ? "Compare and confirm the design before reviewing the files."
                      : null)
                  : null
              }
              busy={busy}
              resubmitting={!!screen.draft.previous}
              unchanged={
                !!screen.draft.original &&
                JSON.stringify(screen.draft.original) === JSON.stringify(screen.draft.fields) &&
                JSON.stringify(screen.draft.previousValues) === JSON.stringify(screen.draft.design?.variables)
              }
              change={(fields) => {
                setError("");
                setScreen({ ...screen, draft: { ...screen.draft, fields } });
              }}
              onPreview={() =>
                void run(async () => ({
                  kind: "preview",
                  draft: screen.draft,
                  files: screen.draft.design
                    ? await (await import("./design")).packageDesign(screen.draft.design, screen.draft.fields)
                    : await buildTemplate(screen.draft.fields),
                }))
              }
            />
          </>
        ) : null}
        {screen.kind === "preview" ? (
          <>
            <Changes draft={screen.draft} />
            {screen.draft.design && (
              <DesignFields design={screen.draft.design} title={screen.draft.fields.title} busy={busy} />
            )}
            <p>
              <strong>{screen.draft.fields.title}</strong> · v{screen.draft.fields.version} ·{" "}
              {screen.draft.fields.displayName} · Apache 2.0
            </p>
            <PackageFiles files={screen.files} generated />
            <ActionButton
              size="sm"
              label="Back to edit"
              isDisabled={busy}
              onPress={() => void run(async () => ({ kind: "edit", draft: screen.draft }))}
            />
            {features.isSuccess && (
              <Confirm
                busy={busy}
                enabled={features.data.template_review_enabled === true}
                send={() =>
                  void run(async () => {
                    const { submission } = await queue.submit(
                      screen.files,
                      source,
                      screen.draft.previous?.id,
                    );
                    return { kind: "detail", review: false, detail: { submission, files: screen.files } };
                  })
                }
              />
            )}
          </>
        ) : null}
        {screen.kind === "detail" ? (
          <>
            <Summary item={screen.detail.submission} />
            <details>
              <summary>Package digest</summary>
              <code>{screen.detail.submission.digest}</code>
            </details>
            <PackageFiles files={screen.detail.files} />
            {!screen.review && ["changes-requested", "rejected"].includes(screen.detail.submission.status) ? (
              <ActionButton
                label="Revise and resubmit"
                isDisabled={busy}
                onPress={() =>
                  void run(async () => {
                    const preserved = (await import("./design")).reopenDesign(screen.detail.files);
                    const original = preserved?.fields ?? restoreDraft(screen.detail.files);
                    return {
                      kind: "edit",
                      draft: {
                        previous: screen.detail.submission,
                        fields: original,
                        original,
                        design: preserved?.design,
                        previousValues: preserved?.design.variables,
                      },
                    };
                  })
                }
              />
            ) : null}
            {screen.review && ["pending", "approved"].includes(screen.detail.submission.status) ? (
              <>
                <p>
                  {screen.detail.submission.status === "approved"
                    ? "Only record publication after verifying the live gallery. This action does not publish files."
                    : "Inspect all files offline. Import the independent review decision for this exact digest. Never use a record supplied by a contributor."}
                </p>
                <label className={styles.number}>
                  Decision record (JSON)
                  <textarea
                    rows={4}
                    maxLength={8000}
                    disabled={busy}
                    value={receipt}
                    onChange={(e) => setReceipt(e.target.value)}
                  />
                </label>
                <ActionButton
                  label="Record decision"
                  isDisabled={!receipt.trim() || busy}
                  onPress={() =>
                    void run(async () => {
                      const { submission } = await queue.decide(screen.detail.submission, receipt);
                      return { ...screen, detail: { ...screen.detail, submission } };
                    })
                  }
                />
              </>
            ) : null}
            {!source ? (
              <ActionButton
                label="Back to submissions"
                isDisabled={busy}
                onPress={() => void run(async () => ({ ...home, review: screen.review }))}
              />
            ) : null}
          </>
        ) : null}
        {features.isPending ? <p role="status">Checking reviewer availability…</p> : null}
        {features.isError ? (
          <>
            <p role="alert">Could not check reviewer availability. Your draft has not been sent.</p>
            <ActionButton
              label="Retry reviewer check"
              isDisabled={features.isFetching}
              onPress={() => void features.refetch()}
            />
          </>
        ) : null}
        {error ? (
          <p role="alert" className={styles.alert}>
            {error}
          </p>
        ) : null}
        <div className={styles.actions}>
          <ActionButton
            label={screen.kind === "detail" ? "Done" : "Cancel"}
            variant="tertiary"
            isDisabled={busy}
            onPress={onClose}
          />
        </div>
      </div>
    </ModalShell>
  );
}
