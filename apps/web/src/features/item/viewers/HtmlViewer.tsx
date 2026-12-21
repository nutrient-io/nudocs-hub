import {
  BRIDGE_UNAVAILABLE,
  type BridgeHttpAnswer,
  type CommentTransport,
  type MountedArtifact,
  mountArtifact,
  parseBridgeCall,
} from "@artifact-hub/sandbox/client";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ApiError, downloadUrl, errorMessage } from "../../../api/client";
import type { Render } from "../../../api/types";
import { api } from "../../../app/api";
import { recordViewerEvent } from "../../../app/viewerDiagnostics";
import { ActionButton, InlineAlert, ProgressSpinner } from "../../../components/ui";
import { itemKeys } from "../queries";
import { HtmlComments } from "./HtmlComments";
import type { HtmlRenderInfo, ViewerProps } from "./types";
import { isViewerNoticeVisible, VIEWER_NOTICE_TEXT } from "./viewerNotice";
import styles from "./viewers.module.css";

type State =
  | { status: "loading" }
  | { status: "mounting"; render: Render }
  | { status: "rendered"; render: Render }
  | { status: "cannot-render-static" }
  | { status: "error"; message: string; retryable?: boolean };

/**
 * An HTML version, rendered by the sandbox: the render endpoint decides the mode on the server
 *  and returns the prepared HTML and the item's content origin; mountArtifact puts
 * the shim frame on that origin and hands it the HTML by postMessage. The HTML never touches
 * this page's DOM. The mount is destroyed on unmount, version change and re-render.
 */
export function HtmlViewer({
  item,
  version,
  config,
  onHtmlRenderChange,
  htmlComments,
  modalOpen,
}: ViewerProps) {
  const queryClient = useQueryClient();
  const frameRef = useRef<HTMLDivElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<State>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [commentTransport, setCommentTransport] = useState<CommentTransport | null>(null);
  const render = item.render;
  // The server decides the mode; re-render whenever what decides it changes. The item's grants
  // (`capabilities.approved` of get) are in the key too, so an approval or a revocation mounts the
  // page again, whichever version it displays ("The wire"): the effective list would
  // not do, since get computes it for the current version only.
  const approved = item.capabilities?.approved.join(",") ?? "";
  const renderKey = `${version.id}:${render?.mode}:${render?.interactive_opt_in}:${approved}`;
  const maxFileBytes = config.limits.max_artifact_file_bytes;

  const startMount = (container: HTMLElement, r: Render, isCancelled: () => boolean): MountedArtifact => {
    // The broker's way to the hub: the render's id stays here, in the app page.
    const renderId = r.render_id;
    const viewerEffective = r.capabilities.includes("viewer");
    const onBridgeCall = (message: string, signal: AbortSignal): Promise<BridgeHttpAnswer> => {
      const parsed = parseBridgeCall(message);
      if (parsed?.method.startsWith("viewer.")) {
        if (viewerEffective) {
          if (!isViewerNoticeVisible(noticeRef.current)) {
            return Promise.resolve({ ok: false, error: BRIDGE_UNAVAILABLE });
          }
          return api.bridge(r.item_id, r.version_id, renderId, message, signal, { viewerNotice: true });
        }
        // Without `viewer` effective in this render, omit X-Hub-Viewer-Notice so unapproved items
        // receive `not_approved` and stale tabs approved elsewhere receive `not_effective`.
        return api.bridge(r.item_id, r.version_id, renderId, message, signal);
      }
      return api.bridge(r.item_id, r.version_id, renderId, message, signal);
    };

    recordViewerEvent("Frame starting");
    const mounted: MountedArtifact = mountArtifact(container, {
      contentOrigin: r.content_origin,
      mode: r.mode,
      html: r.html,
      commentAnchors: r.comment_anchors_supported,
      bridge: onBridgeCall,
      ...(maxFileBytes !== undefined ? { maxFileBytes } : {}),
      bridgeFiles: {
        add: async (input, signal) => {
          const answer = await api.bridgeAddFile(r.item_id, r.version_id, renderId, input, signal);
          if (answer.ok) {
            void queryClient.invalidateQueries({ queryKey: itemKeys.files(r.item_id) });
            void queryClient.invalidateQueries({ queryKey: itemKeys.filesProbe(r.item_id) });
          }
          return answer;
        },
        get: (fileId, signal) => api.bridgeGetFile(r.item_id, r.version_id, renderId, fileId, signal),
      },
    });
    setCommentTransport(mounted.comments ?? null);

    (async () => {
      try {
        await mounted.rendered;
        if (!isCancelled()) {
          recordViewerEvent("Frame ready");
          setState((prev) =>
            prev.status === "loading" || (prev.status === "mounting" && prev.render === r)
              ? { status: "rendered", render: r }
              : prev,
          );
        }
      } catch (err) {
        mounted.destroy();
        if (!isCancelled()) {
          recordViewerEvent("Frame failed");
          setCommentTransport(null);
          setState({ status: "error", message: errorMessage(err) });
        }
      }
    })();

    return mounted;
  };
  const startMountRef = useRef(startMount);
  startMountRef.current = startMount;

  // Step 1: fetch the prepared render. When `viewer` is effective, entering `"mounting"` lets
  // React commit the hub-owned viewer notice banner before step 2 mounts the sandboxed iframe,
  // preventing a race with an immediate `viewer.get` call on page load. When `viewer` is not
  // effective, mount immediately in this effect and skip the extra `"mounting"` commit pass.
  // biome-ignore lint/correctness/useExhaustiveDependencies: renderKey stands for the inputs that change the render
  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    let directMount: MountedArtifact | null = null;
    setState({ status: "loading" });
    setCommentTransport(null);

    (async () => {
      try {
        const r = await api.render(item.id, version.id, controller.signal);
        if (cancelled) return;
        recordViewerEvent("HTML loaded");
        if (r.capabilities.includes("viewer")) {
          setState({ status: "mounting", render: r });
          return;
        }
        const container = frameRef.current;
        if (!container) return;
        directMount = startMountRef.current(container, r, () => cancelled);
      } catch (err) {
        if (cancelled) return;
        recordViewerEvent("Render failed");
        if (err instanceof ApiError && err.code === "cannot_render_static")
          setState({ status: "cannot-render-static" });
        else
          setState({
            status: "error",
            message: errorMessage(err),
            retryable: err instanceof ApiError && err.status === 503 && err.code === "unavailable",
          });
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      directMount?.destroy();
    };
  }, [item.id, renderKey, attempt]);

  const activeRender = state.status === "mounting" || state.status === "rendered" ? state.render : null;
  const showViewerNotice = activeRender?.capabilities.includes("viewer") === true;
  // Defer mounting a newly approved `viewer`-capable render while a host modal covers the notice
  // banner so immediate `viewer.get()` calls on load succeed as soon as the modal closes.
  // Non-viewer renders mount directly in step 1, so step 2 only runs when `showViewerNotice` is true.
  const noticeMountRender =
    showViewerNotice && !(state.status === "mounting" && modalOpen) ? activeRender : null;

  // Step 2 (viewer-capable renders only): mount the sandboxed iframe once `viewer-notice` has
  // committed and is unoccluded. `noticeMountRender` keeps the same object reference across
  // `"mounting"` -> `"rendered"`, so completing the handshake or later opening a modal never remounts.
  useEffect(() => {
    if (!noticeMountRender) return;
    const container = frameRef.current;
    if (!container) return;
    let cancelled = false;
    const mounted = startMountRef.current(container, noticeMountRender, () => cancelled);

    return () => {
      cancelled = true;
      mounted.destroy();
    };
  }, [noticeMountRender]);

  const onHtmlRenderChangeRef = useRef(onHtmlRenderChange);
  onHtmlRenderChangeRef.current = onHtmlRenderChange;
  useEffect(() => {
    const info: HtmlRenderInfo =
      state.status === "rendered"
        ? { status: "rendered", mode: state.render.mode, report: state.render.report }
        : state.status === "mounting"
          ? { status: "mounting", mode: state.render.mode }
          : state.status === "error"
            ? { status: "error", message: state.message }
            : state.status === "cannot-render-static"
              ? { status: "cannot-render-static" }
              : { status: "loading" };
    onHtmlRenderChangeRef.current?.(info);
  }, [state]);
  useEffect(() => () => onHtmlRenderChangeRef.current?.(null), []);

  const shown = state.status === "rendered" ? state.render : null;

  return (
    <div className={styles.viewer}>
      {showViewerNotice ? (
        <div ref={noticeRef} role="status" className={styles.viewerNotice} data-testid="viewer-notice">
          {VIEWER_NOTICE_TEXT}
        </div>
      ) : null}

      <div className={styles.stage}>
        <div
          ref={frameRef}
          className={styles.frame}
          data-testid="artifact-frame"
          data-render-status={state.status}
          data-render-mode={shown?.mode ?? ""}
        />
        {shown && commentTransport && htmlComments ? (
          <HtmlComments transport={commentTransport} item={item} version={version} controls={htmlComments} />
        ) : null}
        {state.status === "loading" || state.status === "mounting" ? (
          <div className={styles.overlay}>
            <ProgressSpinner aria-label="Loading the page" size="md" />
          </div>
        ) : null}
        {state.status === "cannot-render-static" ? (
          <div className={styles.overlay} data-testid="cannot-render-static">
            <div className={styles.unavailable}>
              <h2 className={styles.unavailableTitle}>This page cannot be shown in static view</h2>
              <p className={styles.muted}>
                Scripts are off for this item, and after removing them the page does not settle into a safe,
                stable form, so the hub will not display it. You can still download the original.
              </p>
              <div>
                <ActionButton
                  label="Download original"
                  variant="primary"
                  onPress={() => window.location.assign(downloadUrl(item.id, version.id))}
                />
              </div>
            </div>
          </div>
        ) : null}
        {state.status === "error" ? (
          <div className={styles.overlay}>
            <div className={styles.unavailable}>
              <InlineAlert
                arrangement="multi"
                variant="error"
                title={state.retryable ? "Preview temporarily unavailable" : "Could not show this page"}
                description={state.retryable ? "Try again in a moment." : state.message}
                {...(state.retryable
                  ? { actionLabel: "Try again", onAction: () => setAttempt((value) => value + 1) }
                  : {})}
              />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
