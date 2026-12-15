import { describe, expect, it } from "vitest";
import { parsePageConfig } from "./pageConfig";
import { itemPath, libraryPath, parseRoute } from "./router";

describe("parseRoute", () => {
  it("maps the hub's page routes", () => {
    expect(parseRoute("/", "")).toEqual({ name: "library" });
    expect(parseRoute("/i/itm_1", "")).toEqual({ name: "item", id: "itm_1", versionId: null });
    expect(parseRoute("/i/itm_1", "?v=ver_2")).toEqual({ name: "item", id: "itm_1", versionId: "ver_2" });
    expect(parseRoute("/settings", "")).toEqual({ name: "not-found", path: "/settings" });
    expect(parseRoute("/settings/features", "")).toEqual({ name: "settings-features" });
    expect(parseRoute("/settings/tokens", "")).toEqual({ name: "settings-tokens" });
    expect(parseRoute("/device", "")).toEqual({ name: "device", code: null });
    expect(parseRoute("/device", "?code=ABCD-EFGH")).toEqual({ name: "device", code: "ABCD-EFGH" });
    expect(parseRoute("/getting-started", "")).toEqual({ name: "getting-started" });
    expect(parseRoute("/getting-started/", "")).toEqual({ name: "getting-started" });
    expect(parseRoute("/welcome", "")).toEqual({ name: "welcome" });
    expect(parseRoute("/welcome/", "")).toEqual({ name: "welcome" });
    expect(parseRoute("/settings/other", "")).toEqual({ name: "not-found", path: "/settings/other" });
    expect(parseRoute("/i/a/b", "")).toEqual({ name: "not-found", path: "/i/a/b" });
  });

  it("round-trips item paths with a version", () => {
    const p = itemPath("itm_1", "ver_2");
    expect(p).toBe("/i/itm_1?v=ver_2");
    const [path, search] = p.split("?");
    expect(parseRoute(path ?? "", `?${search}`)).toEqual({ name: "item", id: "itm_1", versionId: "ver_2" });
    expect(itemPath("itm_1", null)).toBe("/i/itm_1");
  });

  it("round-trips item paths with ?panel=comments", () => {
    const p = itemPath("itm_1", null, { panel: "comments" });
    expect(p).toBe("/i/itm_1?panel=comments");
    const [path, search] = p.split("?");
    expect(parseRoute(path ?? "", `?${search}`)).toEqual({
      name: "item",
      id: "itm_1",
      versionId: null,
      panel: "comments",
    });

    const withVersion = itemPath("itm_1", "ver_3", { panel: "comments" });
    expect(withVersion).toBe("/i/itm_1?v=ver_3&panel=comments");
    const [vp, vs] = withVersion.split("?");
    expect(parseRoute(vp ?? "", `?${vs}`)).toEqual({
      name: "item",
      id: "itm_1",
      versionId: "ver_3",
      panel: "comments",
    });
    expect(parseRoute("/i/itm_1", "?panel=unknown")).toEqual({ name: "item", id: "itm_1", versionId: null });
  });

  it("round-trips library scope and collection URLs for browser back navigation", () => {
    expect(libraryPath()).toBe("/");
    expect(libraryPath({ scope: "all" })).toBe("/");
    expect(libraryPath({ scope: "review" })).toBe("/?scope=review");
    expect(libraryPath({ collectionId: "col_1" })).toBe("/?collection=col_1");
    expect(libraryPath({ scope: "owned", collectionId: "col_1" })).toBe("/?scope=owned&collection=col_1");

    expect(parseRoute("/", "?scope=review")).toEqual({ name: "library", scope: "review" });
    expect(parseRoute("/", "?collection=col_1")).toEqual({ name: "library", collectionId: "col_1" });
    expect(parseRoute("/", "?scope=owned&collection=col_1")).toEqual({
      name: "library",
      scope: "owned",
      collectionId: "col_1",
    });
    expect(parseRoute("/", "?scope=invalid")).toEqual({ name: "library" });
  });
});

describe("parsePageConfig", () => {
  it("accepts the hub's meta content and refuses anything else", () => {
    expect(parsePageConfig('{"authMode":"dev","appOrigin":"http://hub.localhost:3000"}')).toEqual({
      authMode: "dev",
      appOrigin: "http://hub.localhost:3000",
    });
    expect(
      parsePageConfig('{"authMode":"oidc","appOrigin":"https://hub.example.com","brandName":"NuDocs Hub"}'),
    ).toEqual({
      authMode: "oidc",
      appOrigin: "https://hub.example.com",
      brandName: "NuDocs Hub",
    });
    expect(parsePageConfig('{"authMode":"other","appOrigin":"x"}')).toBeNull();
    expect(parsePageConfig("not json")).toBeNull();
    expect(parsePageConfig(null)).toBeNull();
  });
});
