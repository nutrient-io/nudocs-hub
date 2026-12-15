import { useEffect, useState } from "react";
import type { PresenceViewer } from "../../api/types";
import { api } from "../../app/api";
import styles from "./PresenceBar.module.css";

const HEARTBEAT_INTERVAL_MS = 20_000;
const MAX_VISIBLE_AVATARS = 4;

/** Derives 1–2 uppercase initials from a display name or email. */
export function viewerInitials(name: string, email: string): string {
  const trimmed = name.trim();
  if (trimmed.length > 0) {
    const parts = trimmed.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0]?.[0] ?? ""}${parts[parts.length - 1]?.[0] ?? ""}`.toUpperCase();
    }
    return trimmed.slice(0, 2).toUpperCase();
  }
  const local = email.split("@")[0] ?? "?";
  return local.slice(0, 2).toUpperCase();
}

/** Deterministic subtle hue per userId so avatars are visually distinct without external assets. */
function avatarColor(userId: string): string {
  const palette = ["#334155", "#0f766e", "#4338ca", "#b45309", "#6d28d9", "#0369a1", "#4d7c0f"];
  let hash = 0;
  for (let i = 0; i < userId.length; i++) hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  return palette[Math.abs(hash) % palette.length] ?? "#334155";
}

/**
 * Maintains a lightweight presence heartbeat while the user has the item open and visible,
 * and fires a keepalive DELETE on unmount / pagehide. Runs strictly outside the artifact sandbox.
 */
export function useItemPresence(
  itemId: string,
  mode: "viewing" | "editing",
  enabled = true,
): PresenceViewer[] {
  const [viewers, setViewers] = useState<PresenceViewer[]>([]);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const ping = async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      try {
        const res = await api.presenceHeartbeat(itemId, mode);
        if (active) setViewers(res.viewers);
      } catch {
        // Presence is advisory; never interrupt reading/editing on transient errors.
      }
    };
    void ping();
    const timer = window.setInterval(() => void ping(), HEARTBEAT_INTERVAL_MS);
    const onVis = () => {
      if (document.visibilityState === "visible") void ping();
    };
    const onLeave = () => {
      api.presenceLeave(itemId);
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("pagehide", onLeave);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("pagehide", onLeave);
      api.presenceLeave(itemId);
    };
  }, [itemId, mode, enabled]);

  return viewers;
}

export function PresenceBar({
  viewers,
  currentUserId,
}: {
  viewers: readonly PresenceViewer[];
  currentUserId: string | null;
}) {
  if (viewers.length === 0) return null;
  // Put other active teammates first, followed by self.
  const ordered = [...viewers].sort((a, b) => {
    const aSelf = a.userId === currentUserId ? 1 : 0;
    const bSelf = b.userId === currentUserId ? 1 : 0;
    if (aSelf !== bSelf) return aSelf - bSelf;
    if (a.mode !== b.mode) return a.mode === "editing" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const shown = ordered.slice(0, MAX_VISIBLE_AVATARS);
  const overflow = ordered.length - shown.length;
  const othersCount = viewers.filter((v) => v.userId !== currentUserId).length;
  const ariaLabel =
    othersCount === 0
      ? "Only you are viewing this item"
      : `${othersCount} other ${othersCount === 1 ? "person" : "people"} active on this item`;

  return (
    <output className={styles.bar} aria-label={ariaLabel} data-testid="presence-bar">
      <span className={styles.liveDot} aria-hidden="true" />
      <div className={styles.stack}>
        {shown.map((v) => {
          const isSelf = v.userId === currentUserId;
          const label = `${v.name || v.email}${isSelf ? " (you)" : ""} — ${v.mode === "editing" ? "Editing" : "Viewing"}`;
          return (
            <span
              key={v.userId}
              role="img"
              className={`${styles.avatar} ${v.mode === "editing" ? styles.editing : ""} ${isSelf ? styles.self : ""}`}
              style={{ backgroundColor: avatarColor(v.userId) }}
              title={label}
              aria-label={label}
              data-testid="presence-avatar"
            >
              {viewerInitials(v.name, v.email)}
            </span>
          );
        })}
        {overflow > 0 ? (
          <span className={styles.overflow} title={`${overflow} more active`}>
            +{overflow}
          </span>
        ) : null}
      </div>
    </output>
  );
}
