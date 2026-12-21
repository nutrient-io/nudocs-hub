import { createApiClient } from "../api/client";
import { viewerFetch } from "./viewerDiagnostics";

// The app's one API client. A 401 from any call in the current session generation notifies the
// session, which clears cached data and shows the signed-out state. Bumping the generation on
// sign-in/sign-out/401 prevents a late 401 from an older parallel request from clearing a new session.
const unauthorizedListeners = new Set<() => void>();
let sessionGeneration = 0;

export function getSessionGeneration(): number {
  return sessionGeneration;
}

export function bumpSessionGeneration(): void {
  sessionGeneration += 1;
}

export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

export function notifyUnauthorized(): void {
  bumpSessionGeneration();
  for (const l of unauthorizedListeners) l();
}

export const api = createApiClient({
  fetch: viewerFetch,
  onUnauthorized: notifyUnauthorized,
  getSessionGeneration: () => sessionGeneration,
});
