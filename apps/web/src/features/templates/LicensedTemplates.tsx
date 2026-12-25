import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { api, getSessionGeneration } from "../../app/api";
import { itemPath, navigate } from "../../app/router";
import { useSignedIn } from "../../app/session";
import { ActionButton } from "../../components/ui";
import styles from "./TemplateDialog.module.css";

type Part = { id: string; title: string; version: string; sha256: string };
type Delivery = {
  orderId: string;
  offerId: string;
  version: string;
  licenseId: string;
  sellerId: string;
  reviewDigest: string;
  files: Part[];
};

export function LicensedTemplates({
  onClose,
  busy,
  setBusy,
}: {
  onClose: () => void;
  busy: boolean;
  setBusy: (value: boolean) => void;
}) {
  const { user } = useSignedIn();
  const cache = useQueryClient();
  const guard = useRef(false);
  const [failed, setFailed] = useState(false);
  const query = useQuery({
    queryKey: ["licensed-templates", user.id],
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) =>
      api.request<{ deliveries: Delivery[] }>(
        `/api/licensed-templates?as_user=${encodeURIComponent(user.id)}`,
        { signal },
      ),
  });
  const copy = async (order: Delivery, file: Part) => {
    if (guard.current || busy) return;
    guard.current = true;
    setFailed(false);
    setBusy(true);
    const generation = getSessionGeneration();
    try {
      const { orderId, offerId, version, licenseId, reviewDigest } = order;
      const { item } = await api.request<{ item: { id: string } }>("/api/licensed-templates/import", {
        method: "POST",
        body: {
          orderId,
          offerId,
          version,
          licenseId,
          reviewDigest,
          fileId: file.id,
          sha256: file.sha256,
          as_user: user.id,
          confirmed: true,
        },
      });
      if (generation !== getSessionGeneration()) return;
      void cache.invalidateQueries({ queryKey: ["items"] });
      void cache.invalidateQueries({ queryKey: ["dashboard"] });
      onClose();
      navigate(itemPath(item.id));
    } catch {
      if (generation === getSessionGeneration()) {
        setFailed(true);
        void query.refetch();
      }
    } finally {
      guard.current = false;
      setBusy(false);
    }
  };
  return (
    <section className={styles.summary} aria-label="Licensed templates">
      <div className={styles.actions}>
        <strong>Licensed templates</strong>
        <ActionButton
          label="Refresh deliveries"
          variant="tertiary"
          size="sm"
          isDisabled={busy || query.isFetching}
          onPress={() => {
            setFailed(false);
            void query.refetch();
          }}
        />
      </div>
      <p>Sandbox only. Each import creates a new private item. No payment is taken.</p>
      {failed ? (
        <p role="alert">
          Couldn’t confirm this import. Check your library before retrying. If access changed, contact the
          seller.
        </p>
      ) : null}
      {query.isFetching ? (
        <p role="status">Checking delivery…</p>
      ) : query.isError ? (
        <p role="alert">Delivery details are unavailable. Ask the operator to check the reviewed package.</p>
      ) : !query.data?.deliveries.length ? (
        <p>No active deliveries for this account.</p>
      ) : (
        <div className={styles.reviewed}>
          {query.data.deliveries.map((order) => (
            <article className={styles.summary} key={order.orderId}>
              <strong>
                {order.offerId} · v{order.version}
              </strong>
              <p>
                Seller · {order.sellerId}
                <br />
                License · {order.licenseId}
              </p>
              {order.files.map((file) => (
                <div key={file.id} className={styles.licensedRow}>
                  <div>
                    <strong>{file.title}</strong>
                    <p>HTML · v{file.version}</p>
                  </div>
                  <ActionButton
                    label="Import privately"
                    aria-label={`Import ${file.title} privately`}
                    size="sm"
                    isDisabled={busy}
                    onPress={() => void copy(order, file)}
                  />
                </div>
              ))}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
