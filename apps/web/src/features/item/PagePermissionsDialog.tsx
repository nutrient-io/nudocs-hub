import { useState } from "react";
import { errorMessage } from "../../api/client";
import type { Item, Version } from "../../api/types";
import { api } from "../../app/api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ModalShell } from "../../components/ModalShell";
import { ActionButton, InlineAlert } from "../../components/ui";
import { describeMode, describeReport } from "../../lib/report";
import { toastSuccess } from "../../lib/toasts";
import { type PageAccessMemory, PageAccessPanel } from "./PageAccessPanel";
import styles from "./PagePermissionsDialog.module.css";
import type { HtmlRenderInfo } from "./viewers/types";

/**
 * Unified Page Permissions dialog for HTML items:
 * 1. Scripts & view mode (previously split into the History drawer) with C20 risk confirmation
 * 2. Page access capabilities (previously split into a tab inside SharingDialog)
 *
 * Accessible to owners (to toggle scripts and approve/revoke capabilities) and to non-owners
 * (viewer transparency).
 */
export function PagePermissionsDialog({
  item,
  versions,
  pageAccess,
  htmlRenderInfo,
  onItemChanged,
  onClose,
}: {
  item: Item;
  versions: Version[];
  pageAccess: PageAccessMemory;
  htmlRenderInfo: HtmlRenderInfo | null;
  onItemChanged: () => void;
  onClose: () => void;
}) {
  const [confirmOptIn, setConfirmOptIn] = useState(false);
  const [modePending, setModePending] = useState(false);
  const [modeError, setModeError] = useState<string | null>(null);

  const render = item.render;
  const canOptIn = render?.can_opt_in === true;
  const isLoadingRender = htmlRenderInfo?.status === "loading";
  const effectiveMode =
    htmlRenderInfo?.status === "rendered" || htmlRenderInfo?.status === "mounting"
      ? htmlRenderInfo.mode
      : undefined;
  const report =
    htmlRenderInfo?.status === "rendered" && htmlRenderInfo.mode === "static"
      ? describeReport(htmlRenderInfo.report)
      : null;

  const setInteractive = async (interactive: boolean) => {
    setModePending(true);
    setModeError(null);
    try {
      await api.setRenderMode(item.id, interactive);
      toastSuccess(interactive ? "Scripts allowed for this item" : "Scripts turned off for this item");
      setConfirmOptIn(false);
      onItemChanged();
    } catch (err) {
      setModeError(errorMessage(err));
    } finally {
      setModePending(false);
    }
  };

  return (
    <>
      <ModalShell
        isOpen
        onClose={onClose}
        title={`Page permissions — “${item.title}”`}
        size="lg"
        isDismissable={!modePending}
        data-testid="page-access-dialog"
        footer={
          <div className={styles.footerRow}>
            <span />
            <ActionButton label="Done" variant="secondary" isDisabled={modePending} onPress={onClose} />
          </div>
        }
      >
        <div className={styles.sections}>
          <section className={styles.section} aria-labelledby="page-permissions-scripts-heading">
            <h3 id="page-permissions-scripts-heading" className={styles.sectionTitle}>
              Scripts &amp; view mode
            </h3>
            <div className={styles.modeCard}>
              <div className={styles.modeText}>
                {effectiveMode ? (
                  <>
                    <span data-testid="render-mode" data-mode={effectiveMode}>
                      {describeMode(effectiveMode, item.data_class, render?.interactive_opt_in === true)}
                    </span>
                    {report ? (
                      <span className={styles.muted} data-testid="render-report">
                        {report}
                      </span>
                    ) : null}
                  </>
                ) : htmlRenderInfo?.status === "cannot-render-static" ? (
                  <>
                    <span data-testid="render-mode-unavailable">
                      This page could not be shown in static view.
                    </span>
                    {render ? (
                      <span className={styles.muted}>
                        Saved script setting:{" "}
                        {render.interactive_opt_in
                          ? "scripts allowed"
                          : render.mode === "interactive"
                            ? "scripts enabled for working items"
                            : "scripts off"}
                        .
                      </span>
                    ) : null}
                  </>
                ) : htmlRenderInfo?.status === "error" ? (
                  <>
                    <span data-testid="render-mode-error">
                      Could not render this page ({htmlRenderInfo.message}).
                    </span>
                    {render ? (
                      <span className={styles.muted}>
                        Saved script setting:{" "}
                        {render.interactive_opt_in
                          ? "scripts allowed"
                          : render.mode === "interactive"
                            ? "scripts enabled for working items"
                            : "scripts off"}
                        .
                      </span>
                    ) : null}
                  </>
                ) : isLoadingRender ? (
                  <span className={styles.muted}>Preparing the page…</span>
                ) : render ? (
                  <span className={styles.muted}>
                    Saved script setting:{" "}
                    {render.interactive_opt_in
                      ? "scripts allowed"
                      : render.mode === "interactive"
                        ? "scripts enabled for working items"
                        : "scripts off"}
                    .
                  </span>
                ) : null}
              </div>
              {canOptIn && !isLoadingRender ? (
                <div className={styles.modeAction}>
                  {render?.interactive_opt_in ? (
                    <ActionButton
                      label={modePending ? "Turning scripts off…" : "Turn scripts off"}
                      variant="secondary"
                      size="sm"
                      isDisabled={modePending}
                      onPress={() => void setInteractive(false)}
                    />
                  ) : (
                    <ActionButton
                      label="Allow scripts for this item"
                      variant="secondary"
                      size="sm"
                      isDisabled={modePending}
                      onPress={() => {
                        setModeError(null);
                        setConfirmOptIn(true);
                      }}
                    />
                  )}
                </div>
              ) : null}
            </div>
            {modeError && !confirmOptIn ? (
              <InlineAlert
                arrangement="multi"
                variant="error"
                title="Could not change the view"
                description={modeError}
              />
            ) : null}
          </section>

          <section
            className={`${styles.section} ${styles.sectionDivider}`}
            aria-labelledby="page-permissions-access-heading"
          >
            <h3 id="page-permissions-access-heading" className={styles.sectionTitle}>
              Capabilities
            </h3>
            <PageAccessPanel item={item} versions={versions} memory={pageAccess} />
          </section>
        </div>
      </ModalShell>

      {confirmOptIn ? (
        <ConfirmDialog
          title={`Allow scripts for “${item.title}”?`}
          confirmLabel="Allow scripts"
          danger
          isPending={modePending}
          error={modeError}
          onConfirm={() => void setInteractive(true)}
          onCancel={() => setConfirmOptIn(false)}
        >
          <p>
            A page that runs scripts can send out anything it can read, including everything shown in it, and
            the hub cannot stop that. Only allow scripts if you trust whatever produced this page.
          </p>
          <p>
            Everyone who opens this item will then see the interactive view. You can turn scripts off again.
          </p>
        </ConfirmDialog>
      ) : null}
    </>
  );
}
