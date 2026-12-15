// The hub's rendition routes (src/renditions.ts): which producer serves which item kind.
import {
  DWS_BUILD_PRODUCER,
  DwsConfigError,
  HTML_MARKDOWN_PRODUCER,
  pickRenditionRoute,
} from "@artifact-hub/core";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { DWS_DATA_CLASSES } from "../src/dws-viewer.js";
import { describeRenditionRoutes, renditionRoutes } from "../src/renditions.js";
import { baseEnv } from "./helpers.js";

const withKey = {
  DWS_API_KEY: "dws-secret-value-routes",
  DWS_DOCUMENT_ENGINE_ORIGINS: "https://de.example.test",
};

describe("renditionRoutes", () => {
  it("serves html locally, for every data class, and nothing else without DWS_API_KEY or when DWS_RENDITIONS=0", () => {
    for (const env of [baseEnv(), baseEnv({ ...withKey, DWS_RENDITIONS: "0" })]) {
      const routes = renditionRoutes(loadConfig(env), env);
      const html = pickRenditionRoute(routes, "html", "markdown");
      expect(html?.producer.producer).toBe(HTML_MARKDOWN_PRODUCER);
      expect(html?.dataClasses).toEqual(["working", "confidential", "customer"]);
      for (const kind of ["pdf", "docx", "xlsx"] as const) {
        expect(pickRenditionRoute(routes, kind, "markdown"), kind).toBeNull();
      }
      expect(describeRenditionRoutes(routes)).toBe("html hub_html_markdown, pdf none, docx none, xlsx none");
    }
  });

  it("with DWS_API_KEY (defaulting DWS_RENDITIONS on) or DWS_RENDITIONS=1 builds pdf, docx and xlsx through DWS for working only by default, html still locally", () => {
    for (const env of [
      baseEnv({ ...withKey, DWS_API_URL: "https://dws.example.test" }),
      baseEnv({ ...withKey, DWS_RENDITIONS: "1", DWS_API_URL: "https://dws.example.test" }),
    ]) {
      const routes = renditionRoutes(loadConfig(env), env);
      expect(pickRenditionRoute(routes, "html", "markdown")?.producer.producer).toBe(HTML_MARKDOWN_PRODUCER);
      for (const kind of ["pdf", "docx", "xlsx"] as const) {
        const r = pickRenditionRoute(routes, kind, "markdown");
        expect(r?.producer.producer, kind).toBe(DWS_BUILD_PRODUCER);
        // Its own list (DWS_RENDITIONS_DATA_CLASSES), not the PDF viewer's.
        expect(r?.dataClasses, kind).toEqual(["working"]);
      }
      expect(DWS_DATA_CLASSES).toEqual(["working", "confidential"]);
      expect(describeRenditionRoutes(routes)).toBe(
        "html hub_html_markdown, pdf dws_viewer_build, docx dws_viewer_build, xlsx dws_viewer_build",
      );
    }
  });

  it("sends confidential items to DWS for a rendition only when DWS_RENDITIONS_DATA_CLASSES names it", () => {
    const env = baseEnv({
      ...withKey,
      DWS_RENDITIONS: "1",
      DWS_RENDITIONS_DATA_CLASSES: "working,confidential",
    });
    const routes = renditionRoutes(loadConfig(env), env);
    expect(pickRenditionRoute(routes, "pdf", "markdown")?.dataClasses).toEqual(["working", "confidential"]);
    expect(pickRenditionRoute(routes, "html", "markdown")?.dataClasses).toEqual([
      "working",
      "confidential",
      "customer",
    ]);
  });

  it("refuses to build the DWS route without a key in the environment", () => {
    const env = baseEnv({ ...withKey, DWS_RENDITIONS: "1" });
    const config = loadConfig(env);
    expect(() => renditionRoutes(config, { ...env, DWS_API_KEY: "" })).toThrow(DwsConfigError);
  });
});
