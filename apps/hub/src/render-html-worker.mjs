// The Hub runs TypeScript directly. Install its existing loader only for the sandbox import.
import { parentPort, workerData } from "node:worker_threads";
import { tsImport } from "tsx/esm/api";

const { prepareArtifactHtml, StaticSanitiseError } = await tsImport("@artifact-hub/sandbox", import.meta.url);
try {
  const result = prepareArtifactHtml(workerData.html, workerData.options);
  // Do not clone an arbitrarily expanded document back to the main thread.
  parentPort.postMessage(
    result.html.length <= 16 * 1024 * 1024 ? { status: "ready", result } : { status: "output_limit" },
  );
} catch (err) {
  // Never transfer parser diagnostics, which may contain document content.
  parentPort.postMessage({ status: err instanceof StaticSanitiseError ? "refused" : "worker_error" });
}
