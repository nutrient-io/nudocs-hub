import { api } from "../../app/api";
import type { TemplateFiles } from "./draft";

export type Source = { item_id: string; version_id: string };
export type Submission = {
  id: string;
  slug: string;
  version: string;
  status: "pending" | "changes-requested" | "rejected" | "approved" | "published";
  reason: string | null;
  created_at: string;
  digest: string;
  previous_id: string | null;
};
export type Detail = { submission: Submission; files: TemplateFiles };

// Always pin the intended account, including when a second tab changes the session.
export function templateQueue(user: string) {
  const current = `?as_user=${encodeURIComponent(user)}`;
  const path = (review: boolean) => (review ? "/api/org/template-submissions" : "/api/template-submissions");
  return {
    source: (item: string, version: string, signal: AbortSignal) =>
      api.request<{ html: string }>(
        `/api/items/${encodeURIComponent(item)}/versions/${encodeURIComponent(version)}/template-source` +
          current,
        { signal },
      ),
    list: (review: boolean, signal: AbortSignal) =>
      api.request<{ submissions: Submission[] }>(path(review) + current, { signal }),
    get: (review: boolean, id: string) =>
      api.request<Detail>(`${path(review)}/${encodeURIComponent(id)}${current}`),
    submit: (files: TemplateFiles, source?: Source, previous?: string) =>
      api.request<{ submission: Submission }>(path(false), {
        method: "POST",
        body: { files, source, previous_id: previous, reviewed: true, rights: true, as_user: user },
      }),
    decide: (item: Submission, receipt: string) => {
      // A reviewer imports a decision made against these exact four files.
      // Ignore any account information in the document.
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(receipt);
      } catch {
        throw new Error("Paste a valid JSON decision record.");
      }
      if (record?.slug !== item.slug || record.version !== item.version || record.digest !== item.digest)
        throw new Error("The decision must match this slug, version and package digest.");
      const expected =
        item.status === "approved" ? ["published"] : ["changes-requested", "rejected", "approved"];
      if (typeof record.status !== "string" || !expected.includes(record.status))
        throw new Error("This decision does not apply to the current review stage.");
      return api.request<{ submission: Submission }>(
        `${path(true)}/${encodeURIComponent(item.id)}/decision`,
        {
          method: "POST",
          body: { ...record, as_user: user },
        },
      );
    },
  };
}
