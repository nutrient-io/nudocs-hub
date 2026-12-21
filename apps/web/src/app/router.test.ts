import { describe, expect, it } from "vitest";
import { parsePageConfig } from "./pageConfig";
import { itemPath, libraryPath, loginReturnPath, parseRoute } from "./router";

it("keeps a valid pin, comments and opt-in diagnostics through OIDC", () => {
  const pathname = "/i/01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const query = "?v=01ARZ3NDEKTSV4RRFFQ69G5FAW&panel=comments&diagnostics=1";
  expect(loginReturnPath({ pathname, search: `${query}&extra=discard` })).toBe(pathname + query);
  expect(loginReturnPath({ pathname, search: "?v=bad" })).toBe("/");
  expect(loginReturnPath({ pathname: "/device", search: "?code=ABCD-EFGH" })).toBe("/device?code=ABCD-EFGH");
});

describe("parseRoute", () => {
  it("rejects malformed item and version segments before any request", () => {
    const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    for (const segment of ["%", "%E0%A4", "bad", "123", `${id}%20extra`, `${id}%2Fother`]) {
      expect(parseRoute(`/i/${segment}`, "").name).toBe("not-found");
      expect(parseRoute(`/i/${id}`, `?v=${segment}`).name).toBe("not-found");
    }
    for (const query of ["?v=", `?v=${id}&v=${id}`])
      expect(parseRoute(`/i/${id}`, query).name).toBe("not-found");
    expect(parseRoute(`/i/${id}/`, "").name).toBe("item");
    expect(
      parseRoute("/i/itm_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", "?v=ver_0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b")
        .name,
    ).toBe("item");
  });
  it("maps the hub's page routes", () => {
    expect(parseRoute("/", "")).toEqual({ name: "library" });
    expect(parseRoute("/i/01ARZ3NDEKTSV4RRFFQ69G5FAV", "")).toEqual({
      name: "item",
      id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      versionId: null,
    });
    expect(parseRoute("/i/01ARZ3NDEKTSV4RRFFQ69G5FAV", "?v=01ARZ3NDEKTSV4RRFFQ69G5FAW")).toEqual({
      name: "item",
      id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      versionId: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
    });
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
    const p = itemPath("01ARZ3NDEKTSV4RRFFQ69G5FAV", "01ARZ3NDEKTSV4RRFFQ69G5FAW");
    expect(p).toBe("/i/01ARZ3NDEKTSV4RRFFQ69G5FAV?v=01ARZ3NDEKTSV4RRFFQ69G5FAW");
    const [path, search] = p.split("?");
    expect(parseRoute(path ?? "", `?${search}`)).toEqual({
      name: "item",
      id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      versionId: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
    });
    expect(itemPath("01ARZ3NDEKTSV4RRFFQ69G5FAV", null)).toBe("/i/01ARZ3NDEKTSV4RRFFQ69G5FAV");
  });

  it("round-trips item paths with ?panel=comments", () => {
    const p = itemPath("01ARZ3NDEKTSV4RRFFQ69G5FAV", null, { panel: "comments" });
    expect(p).toBe("/i/01ARZ3NDEKTSV4RRFFQ69G5FAV?panel=comments");
    const [path, search] = p.split("?");
    expect(parseRoute(path ?? "", `?${search}`)).toEqual({
      name: "item",
      id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      versionId: null,
      panel: "comments",
    });

    const withVersion = itemPath("01ARZ3NDEKTSV4RRFFQ69G5FAV", "01ARZ3NDEKTSV4RRFFQ69G5FAX", {
      panel: "comments",
    });
    expect(withVersion).toBe("/i/01ARZ3NDEKTSV4RRFFQ69G5FAV?v=01ARZ3NDEKTSV4RRFFQ69G5FAX&panel=comments");
    const [vp, vs] = withVersion.split("?");
    expect(parseRoute(vp ?? "", `?${vs}`)).toEqual({
      name: "item",
      id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      versionId: "01ARZ3NDEKTSV4RRFFQ69G5FAX",
      panel: "comments",
    });
    expect(parseRoute("/i/01ARZ3NDEKTSV4RRFFQ69G5FAV", "?panel=unknown")).toEqual({
      name: "item",
      id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      versionId: null,
    });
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
