// No request data, URLs, error messages or user identifiers belong in this report.
// Use a fixed vocabulary on both write and restore. Each document has its own clock.
const navigationEvents = ["New page", "Page reload", "History navigation"] as const;
const events = [
  ...navigationEvents,
  "Redirect observed",
  "Page hidden",
  "History cache restored",
  "Session check",
  "Sign-in started",
  "Signed in",
  "Sign-in required",
  "Startup failed",
  "Item request",
  "Render request",
  "Render response",
  "Render failed",
  "HTML loaded",
  "Frame starting",
  "Frame ready",
  "Frame failed",
  "PDF preview requested",
  "Download view",
  "Request redirected",
  "Unexpected HTML",
  "Request failed",
  "Network error",
  "Page script error",
] as const;
type ViewerEvent = (typeof events)[number];
type TabStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const key = "nudocs.viewer.events.v1";
const limit = 64;

function readReport(storage: TabStore | undefined): string[] {
  try {
    const text = storage?.getItem(key);
    if (!text || text.length > 4096) return [];
    return text
      .split("\n")
      .filter((line) => {
        const match = /^\d{1,4}s {2}([A-Za-z -]+)$/.exec(line);
        return match && events.some((event) => event === match[1]);
      })
      .slice(-limit);
  } catch {
    return [];
  }
}

export function createReport(storage?: TabStore) {
  const lines = readReport(storage);
  const listeners = new Set<() => void>();
  let stopped = false;
  function update() {
    try {
      if (stopped) storage?.removeItem(key);
      else storage?.setItem(key, lines.join("\n"));
    } catch {
      /* A blocked storage area still permits an in-memory report. */
    }
    for (const listener of listeners) listener();
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => lines.join("\n"),
    record(event: ViewerEvent) {
      if (stopped || !events.includes(event)) return;
      lines.push(`${Math.min(9999, Math.floor(performance.now() / 1000))}s  ${event}`);
      if (lines.length > limit) {
        // Preserve the last navigation boundary even during a long retry loop.
        const isNavigation = (line: string) => navigationEvents.some((e) => line.endsWith(`  ${e}`));
        const onlyMarker = isNavigation(lines[0] ?? "") && !lines.slice(1).some(isNavigation);
        lines.splice(onlyMarker ? 1 : 0, 1);
      }
      update();
    },
    stop() {
      stopped = true;
      lines.length = 0;
      update();
    },
  };
}

export type ViewerReport = ReturnType<typeof createReport>;
let active: ViewerReport | undefined;

export function recordViewerEvent(event: ViewerEvent) {
  active?.record(event);
}

export function startViewerDiagnostics() {
  if (
    !/^\/i\/[^/]+\/?$/.test(location.pathname) ||
    new URLSearchParams(location.search).get("diagnostics") !== "1"
  )
    return;
  let storage: Storage | undefined;
  try {
    storage = window.sessionStorage;
  } catch {
    /* Optional. */
  }
  const report = createReport(storage);
  active = report;
  const nav = performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
  report.record(
    nav?.type === "reload" ? "Page reload" : nav?.type === "back_forward" ? "History navigation" : "New page",
  );
  if (nav?.redirectCount) report.record("Redirect observed");
  // A restored document may predate a clear or another page. Never flush its stale copy.
  window.addEventListener(
    "pagehide",
    () => {
      report.record("Page hidden");
      active = undefined;
    },
    { once: true },
  );
  window.addEventListener("pageshow", (e) => {
    if (e.persisted && readReport(storage).length) createReport(storage).record("History cache restored");
  });
  window.addEventListener("error", () => recordViewerEvent("Page script error"));
  window.addEventListener("unhandledrejection", () => recordViewerEvent("Page script error"));
  return report;
}

// Observe only the viewer's read requests. Never inspect a body or change redirect handling.
export const viewerFetch: typeof fetch = async (input, init) => {
  const report = active;
  if (!report || typeof input !== "string" || (init?.method ?? "GET") !== "GET") return fetch(input, init);
  const render = /^\/api\/items\/[^/]+\/versions\/[^/]+\/render$/.test(input);
  if (render) report.record("Render request");
  else if (input === "/api/me") report.record("Session check");
  else if (/^\/api\/items\/[^/]+$/.test(input)) report.record("Item request");
  else if (input !== "/api/config") return fetch(input, init);
  try {
    const response = await fetch(input, init);
    if (active === report && !init?.signal?.aborted) {
      if (response.redirected) report.record("Request redirected");
      if (response.status === 401) report.record("Sign-in required");
      else if (!response.ok) report.record("Request failed");
      else if (response.headers.get("content-type")?.startsWith("text/html"))
        report.record("Unexpected HTML");
      else if (render) report.record("Render response");
    }
    return response;
  } catch (error) {
    if (active === report && !init?.signal?.aborted) report.record("Network error");
    throw error;
  }
};
