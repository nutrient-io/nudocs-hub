import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { errorMessage } from "../../api/client";
import { api, getSessionGeneration } from "../../app/api";
import { itemPath, navigate } from "../../app/router";
import { useSignedIn } from "../../app/session";
import { ModalShell } from "../../components/ModalShell";
import { ActionButton } from "../../components/ui";
import styles from "./TemplateDialog.module.css";

type Pin = { template_id: string; version: string; sha256: string };
type Template = Pin & {
  title: string;
  goal: string;
  license: string;
  try_it: string;
  original?: Pin & { link?: string; title: string };
  attribution: Record<"assets" | "fonts" | "derivedFrom", { name: string; license: string }[]>;
};
const selection = ({ template_id, version, sha256 }: Pin) => ({ template_id, version, sha256 });

function useCatalog() {
  const { user } = useSignedIn();
  return useQuery({
    queryKey: ["reviewed-templates", user.id],
    gcTime: 0,
    retry: false,
    staleTime: 0,
    queryFn: async ({ signal }) =>
      (
        await api.request<{ templates: Template[] }>("/api/templates", {
          method: "POST",
          body: { action: "search" },
          signal,
        })
      ).templates,
  });
}

// A version note alone is not proof. Match the first version's exact bytes
// and credit locally. Never put the private note or item ID in a referral.
export function OriginalTemplate({
  digest,
  credit,
  onClose,
}: {
  digest: string;
  credit: string | null;
  onClose: () => void;
}) {
  const catalog = useCatalog();
  const matches = catalog.data?.filter(
    (t) => t.sha256 === digest && credit === `From template ${t.template_id} v${t.version}`,
  );
  const source = matches?.length === 1 ? matches[0] : undefined;
  const original = catalog.isFetching || catalog.isError ? undefined : source?.original;
  const link = original?.link;
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [expired, setExpired] = useState(false);
  return (
    <ModalShell isOpen title="Share the original template" onClose={onClose} size="md">
      <div className={styles.content}>
        {catalog.isFetching ? (
          <p role="status">Checking the original…</p>
        ) : link && original && source && !expired ? (
          <>
            <section className={styles.summary}>
              <strong>{original.title}</strong>
              <p>
                {original.template_id} · v{original.version} · {source.license}
              </p>
              <p>This link opens the public original. It gives no access to your copy or its comments.</p>
              <label className={styles.number}>
                Public template link
                <input readOnly value={link} onFocus={(e) => e.target.select()} />
              </label>
            </section>
            <div className={styles.actions}>
              <ActionButton
                label="Copy template link"
                isDisabled={busy}
                onPress={async () => {
                  setBusy(true);
                  try {
                    const check = await api.request<{ template: Template }>("/api/templates", {
                      method: "POST",
                      body: { action: "preview", ...selection(source) },
                    });
                    if (check.template.original?.link !== link) {
                      setExpired(true);
                      return;
                    }
                    try {
                      await navigator.clipboard.writeText(link);
                      setMessage("Template link copied.");
                    } catch {
                      setMessage("Select the public template link above to copy it.");
                    }
                  } catch {
                    setExpired(true);
                  } finally {
                    setBusy(false);
                  }
                }}
              />
              <span role="status">{message}</span>
            </div>
          </>
        ) : (
          <p role="status">No current public original could be verified. Your item has not been shared.</p>
        )}
      </div>
    </ModalShell>
  );
}

export function ReviewedTemplates({
  onClose,
  busy,
  setBusy,
}: {
  onClose: () => void;
  busy: boolean;
  setBusy: (next: boolean) => void;
}) {
  const { user } = useSignedIn();
  const catalog = useCatalog();
  const cache = useQueryClient();
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const guard = useRef(false);
  const query = search.trim();
  const matches = (catalog.data ?? []).filter((t) =>
    query.startsWith("https://")
      ? t.original?.link === query && t.original.template_id === t.template_id
      : [t.template_id, t.title, t.goal].join(" ").toLowerCase().includes(query.toLowerCase()),
  );
  const create = async (t: Template) => {
    if (guard.current || busy) return;
    const generation = getSessionGeneration();
    guard.current = true;
    setBusy(true);
    setError("");
    try {
      const { item } = await api.request<{ item: { id: string } }>("/api/template-copies", {
        method: "POST",
        body: { ...selection(t), confirmed: true, as_user: user.id },
      });
      if (generation !== getSessionGeneration()) return;
      void cache.invalidateQueries({ queryKey: ["items"] });
      void cache.invalidateQueries({ queryKey: ["dashboard"] });
      onClose();
      navigate(itemPath(item.id));
    } catch (e) {
      setError(errorMessage(e));
      void catalog.refetch();
    } finally {
      guard.current = false;
      setBusy(false);
    }
  };
  return (
    <section className={styles.summary} aria-label="Reviewed templates">
      <strong>Use a reviewed template</strong>
      <label className={styles.number}>
        Search or paste a public template link
        <input
          type="search"
          autoComplete="off"
          value={search}
          maxLength={600}
          onChange={(e) => {
            setSearch(e.target.value);
            setError("");
          }}
        />
      </label>
      {catalog.isFetching ? (
        <p role="status">Checking templates…</p>
      ) : catalog.isError ? (
        <p role="alert">The reviewed catalog is unavailable. You can still start from a local file.</p>
      ) : matches.length === 0 ? (
        <p role="status">No current template matches. Check the link or try another search.</p>
      ) : (
        <div className={styles.reviewed}>
          {matches.map((t) => (
            <article key={t.template_id} className={styles.summary}>
              <strong>{t.title}</strong>
              <p>
                {t.template_id} · v{t.version} · {t.license}
              </p>
              <p>{t.goal}</p>
              {t.original && t.original.template_id !== t.template_id ? (
                <p>
                  Original by {t.original.template_id} · {t.original.title} · v{t.original.version}
                </p>
              ) : null}
              {Object.values(t.attribution).some((parts) => parts.length) ? (
                <details>
                  <summary>Credits and licenses</summary>
                  {Object.values(t.attribution)
                    .flat()
                    .map(({ name, license }) => (
                      <p key={name + license}>
                        {name} · {license}
                      </p>
                    ))}
                </details>
              ) : null}
              <p>{t.try_it}</p>
              <div>
                <ActionButton label="Create private copy" isDisabled={busy} onPress={() => void create(t)} />
              </div>
            </article>
          ))}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
