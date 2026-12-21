// Who is signed in, and the hub's front-end config. Starts with GET /api/me: a 401 is the
// signed-out state (a sign-in form in dev mode, a "signed out" page under Cloudflare Access).
// Any later 401 from any API call returns the app to that state (api.ts wires it here).

import { useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiError, errorMessage } from "../api/client";
import type { HubConfig, User } from "../api/types";
import { api, bumpSessionGeneration, onUnauthorized } from "./api";
import type { PageConfig } from "./pageConfig";
import { recordViewerEvent } from "./viewerDiagnostics";

export type SessionState =
  | { status: "loading" }
  | { status: "signed-in"; user: User; config: HubConfig }
  | { status: "signed-out" }
  | { status: "error"; message: string };

interface SessionValue {
  state: SessionState;
  page: PageConfig | null;
  /** Dev mode: sets the dev cookie, then loads the person. Throws ApiError on refusal. */
  signIn(email: string): Promise<void>;
  signOut(): Promise<void>;
  refreshConfig(): Promise<void>;
  retry(): void;
}

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ page, children }: { page: PageConfig | null; children: ReactNode }) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<SessionState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);

  const cancelPendingLoad = useCallback(() => {
    loadSeqRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
  }, []);

  const load = useCallback(async () => {
    cancelPendingLoad();
    const seq = loadSeqRef.current;
    const controller = new AbortController();
    loadAbortRef.current = controller;

    // Start both identity and config requests in parallel, failing fast and aborting the sibling
    // if either request errors or /api/me returns a non-human (agent) principal.
    const AGENT_TOKEN_REFUSAL = Symbol("agent-token");
    const mePromise = api.me(controller.signal).then((me) => {
      if (me.type !== "user") throw AGENT_TOKEN_REFUSAL;
      return me.user;
    });
    const configPromise = api.config(controller.signal);

    try {
      const [user, config] = await Promise.all([mePromise, configPromise]);
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      recordViewerEvent("Signed in");
      setState({ status: "signed-in", user, config });
    } catch (err) {
      if (controller.signal.aborted || seq !== loadSeqRef.current) return;
      if ((err as Error)?.name === "AbortError") return;
      controller.abort();
      if (!(err instanceof ApiError && err.status === 401)) recordViewerEvent("Startup failed");
      if (err === AGENT_TOKEN_REFUSAL) {
        setState({ status: "error", message: "This page is for people. An agent token cannot use it." });
      } else if (err instanceof ApiError && err.status === 401) {
        setState({ status: "signed-out" });
      } else {
        setState({ status: "error", message: errorMessage(err) });
      }
    }
  }, [cancelPendingLoad]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` re-runs the load on retry
  useEffect(() => {
    void load();
    return cancelPendingLoad;
  }, [load, cancelPendingLoad, attempt]);

  useEffect(
    () =>
      onUnauthorized(() => {
        cancelPendingLoad();
        void queryClient.cancelQueries();
        queryClient.clear();
        setState({ status: "signed-out" });
      }),
    [queryClient, cancelPendingLoad],
  );

  const value = useMemo<SessionValue>(
    () => ({
      state,
      page,
      async signIn(email) {
        bumpSessionGeneration();
        cancelPendingLoad();
        await queryClient.cancelQueries();
        await api.devSignIn(email);
        queryClient.clear();
        await load();
      },
      async signOut() {
        const signOutUrl = state.status === "signed-in" ? state.config.sign_out_url : null;
        if (signOutUrl) {
          // Leave active queries untouched until the browser actually leaves: a dirty editor's
          // beforeunload prompt can cancel navigation and keep the user signed in on this page.
          window.location.assign(signOutUrl);
          return;
        }
        if (page?.authMode === "oidc") {
          await api.oidcSignOut();
        } else {
          await api.devSignOut();
        }
        bumpSessionGeneration();
        cancelPendingLoad();
        await queryClient.cancelQueries();
        queryClient.clear();
        setState({ status: "signed-out" });
      },
      async refreshConfig() {
        try {
          const nextConfig = await api.config();
          setState((prev) => (prev.status === "signed-in" ? { ...prev, config: nextConfig } : prev));
        } catch {
          // Session stays intact; next navigation or reload will retry.
        }
      },
      retry() {
        setState({ status: "loading" });
        setAttempt((n) => n + 1);
      },
    }),
    [state, page, queryClient, load, cancelPendingLoad],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const v = useContext(SessionContext);
  if (!v) throw new Error("useSession outside SessionProvider");
  return v;
}

/** The signed-in person and config; only for screens rendered after sign-in. */
export function useSignedIn(): { user: User; config: HubConfig } {
  const { state } = useSession();
  if (state.status !== "signed-in") throw new Error("useSignedIn before sign-in");
  return state;
}
