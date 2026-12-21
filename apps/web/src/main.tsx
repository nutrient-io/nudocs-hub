import "./app/cspSafe";
import "./app/tokens.css";
import "./app/global.css";
import { QueryClient } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ApiError } from "./api/client";
import { AppProviders } from "./app/AppProviders";
import { installBfcacheReloadGuard } from "./app/bfcacheGuard";
import { readPageConfig } from "./app/pageConfig";
import { SessionProvider } from "./app/session";
import { ViewerDiagnosticsPanel } from "./app/ViewerDiagnosticsPanel";
import { startViewerDiagnostics } from "./app/viewerDiagnostics";

const report = startViewerDiagnostics();
installBfcacheReloadGuard();
const page = readPageConfig();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // A 4xx will not get better by asking again; network and 5xx get one more try.
      retry: (count, error) =>
        count < 1 && !(error instanceof ApiError && error.status >= 400 && error.status < 500),
      refetchOnWindowFocus: false,
      staleTime: 10_000,
    },
  },
});

const root = document.getElementById("root");
if (!root) throw new Error("#root missing from index.html");

createRoot(root).render(
  <StrictMode>
    <AppProviders queryClient={queryClient}>
      {report && <ViewerDiagnosticsPanel report={report} />}
      <SessionProvider page={page}>
        <App />
      </SessionProvider>
    </AppProviders>
  </StrictMode>,
);
