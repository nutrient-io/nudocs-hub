// History API router for the page routes the hub serves (apps/hub/src/app.ts PAGE_ROUTES).

import { useSyncExternalStore } from "react";
import type { ItemScope } from "../api/types";

export type ItemPanel = "comments";

const VALID_LIBRARY_SCOPES = new Set<string>(["owned", "shared", "review"]);

// The server also accepts legacy typed UUIDs, then canonicalizes them before serving the page.
function validRouteId(value: string, prefix: "itm_" | "ver_") {
  return (
    /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(value) ||
    (value.startsWith(prefix) &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.slice(prefix.length)))
  );
}

export type Route =
  | { name: "library"; scope?: ItemScope; collectionId?: string }
  | { name: "item"; id: string; versionId: string | null; panel?: ItemPanel }
  | { name: "getting-started" }
  | { name: "welcome" }
  | { name: "settings-features" }
  | { name: "settings-tokens" }
  | { name: "device"; code: string | null }
  | { name: "not-found"; path: string };

export function parseRoute(pathname: string, search: string): Route {
  if (pathname === "/" || pathname === "") {
    const params = new URLSearchParams(search);
    const rawScope = params.get("scope");
    const collectionId = params.get("collection") || "";
    const scope = rawScope && VALID_LIBRARY_SCOPES.has(rawScope) ? (rawScope as ItemScope) : undefined;
    return {
      name: "library",
      ...(scope ? { scope } : {}),
      ...(collectionId ? { collectionId } : {}),
    };
  }
  const item = /^\/i\/([^/]+)\/?$/.exec(pathname);
  if (item?.[1]) {
    const params = new URLSearchParams(search);
    const v = params.get("v");
    let id: string;
    try {
      id = decodeURIComponent(item[1]);
    } catch {
      return { name: "not-found", path: pathname };
    }
    if (
      !validRouteId(id, "itm_") ||
      params.getAll("v").length > 1 ||
      (v !== null && !validRouteId(v, "ver_"))
    ) {
      return { name: "not-found", path: pathname };
    }
    const panel = params.get("panel");
    return {
      name: "item",
      id,
      versionId: v || null,
      ...(panel === "comments" ? { panel: "comments" as const } : {}),
    };
  }
  if (pathname === "/getting-started" || pathname === "/getting-started/") {
    return { name: "getting-started" };
  }
  if (pathname === "/welcome" || pathname === "/welcome/") {
    return { name: "welcome" };
  }
  if (pathname === "/settings/features" || pathname === "/settings/features/") {
    return { name: "settings-features" };
  }
  if (pathname === "/settings/tokens" || pathname === "/settings/tokens/") {
    return { name: "settings-tokens" };
  }
  if (pathname === "/device" || pathname === "/device/") {
    const code = new URLSearchParams(search).get("code");
    return { name: "device", code: code || null };
  }
  return { name: "not-found", path: pathname };
}

export const libraryPath = (opts?: { scope?: ItemScope; collectionId?: string }) => {
  const params = new URLSearchParams();
  if (opts?.scope && opts.scope !== "all") params.set("scope", opts.scope);
  if (opts?.collectionId) params.set("collection", opts.collectionId);
  const query = params.toString();
  return query ? `/?${query}` : "/";
};

export const itemPath = (id: string, versionId?: string | null, opts?: { panel?: ItemPanel }) => {
  const params = new URLSearchParams();
  if (versionId) params.set("v", versionId);
  if (opts?.panel) params.set("panel", opts.panel);
  const query = params.toString();
  return `/i/${encodeURIComponent(id)}${query ? `?${query}` : ""}`;
};

// Preserve only known item parameters through sign-in. Other flows (device codes,
// library filters, settings) own their own query strings.
export function loginReturnPath({ pathname, search }: Pick<Location, "pathname" | "search">) {
  if (!pathname.startsWith("/i/")) return pathname + search;
  const route = parseRoute(pathname, search);
  if (route.name !== "item") return "/";
  const next = itemPath(route.id, route.versionId, route);
  if (new URLSearchParams(search).get("diagnostics") !== "1") return next;
  return `${next}${next.includes("?") ? "&" : "?"}diagnostics=1`;
}

const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("popstate", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("popstate", listener);
  };
}

const snapshot = () => `${window.location.pathname}${window.location.search}`;

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  if (to === snapshot()) return;
  if (opts.replace) window.history.replaceState(null, "", to);
  else window.history.pushState(null, "", to);
  window.scrollTo(0, 0);
  notify();
}

export function useRoute(): Route {
  const loc = useSyncExternalStore(subscribe, snapshot, snapshot);
  const at = loc.indexOf("?");
  return parseRoute(at === -1 ? loc : loc.slice(0, at), at === -1 ? "" : loc.slice(at));
}

/** For an anchor's onClick: handle plain left clicks in the app, leave the rest to the browser. */
export function linkClick(to: string) {
  return (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
}
