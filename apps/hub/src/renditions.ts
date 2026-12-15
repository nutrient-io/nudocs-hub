// The rendition producers this hub uses, in order (core's RenditionRoute, pickRenditionRoute):
// the first whose producer makes the asked-for kind from the item's kind serves it.
//
// - Local HTML to Markdown (core's HtmlMarkdownProducer): always on, and first, so HTML never
//   leaves the hub. Nothing is metered, so it serves every data class.
// - DWS build (core's DwsBuildProducer): PDF, DOCX and XLSX, only with DWS_RENDITIONS=1, using
//   DWS_API_KEY. The bytes go to DWS, so only the classes of its own list,
//   DWS_RENDITIONS_DATA_CLASSES (default working; never customer), C109. It does not use the PDF
//   viewer's list (DWS_DATA_CLASSES in dws-viewer.ts): D20 covers opening a PDF, not renditions.
//   An item of another class is refused before anything is sent.

import {
  DATA_CLASSES,
  dwsBuildProducerFromEnv,
  HtmlMarkdownProducer,
  type RenditionRoute,
} from "@artifact-hub/core";
import type { Config } from "./config.js";

/**
 * The routes for this configuration. `env` is read only for DWS_API_KEY and DWS_API_URL, when
 * DWS_RENDITIONS=1; a missing key there throws DwsConfigError, naming the variable.
 */
export function renditionRoutes(config: Config, env: Record<string, string | undefined>): RenditionRoute[] {
  const routes: RenditionRoute[] = [{ producer: new HtmlMarkdownProducer(), dataClasses: DATA_CLASSES }];
  if (config.dwsRenditions) {
    routes.push({
      producer: dwsBuildProducerFromEnv(
        env,
        config.dwsHtmlWaitControls ? { htmlWaitControls: config.dwsHtmlWaitControls } : {},
      ),
      dataClasses: config.dwsRenditionDataClasses,
    });
  }
  return routes;
}

/** One line for the startup log: which producer serves which item kinds. */
export function describeRenditionRoutes(routes: readonly RenditionRoute[]): string {
  const kinds = ["html", "pdf", "docx", "xlsx"] as const;
  return kinds
    .map((k) => `${k} ${routes.find((r) => r.producer.supports(k, "markdown"))?.producer.producer ?? "none"}`)
    .join(", ");
}
