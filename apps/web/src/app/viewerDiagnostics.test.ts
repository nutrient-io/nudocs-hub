import { afterEach, describe, expect, it, vi } from "vitest";
import { createReport, startViewerDiagnostics, viewerFetch } from "./viewerDiagnostics";

describe("local viewer diagnostics", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  it("retains one page marker, limits history and rejects unrecognized stored text", () => {
    let saved = "0s  New page\n1s  Signed in\n2s  Frame ready https://example.invalid/private\nbad";
    const report = createReport({
      getItem: () => saved,
      setItem: (_, text) => {
        saved = text;
      },
      removeItem: () => {
        saved = "";
      },
    });
    expect(report.snapshot()).toBe("0s  New page\n1s  Signed in");
    report.record("Page reload");
    for (let i = 0; i < 80; i++) report.record("Frame ready");
    expect(saved.split("\n")).toHaveLength(64);
    expect(saved).toContain("Page reload");
    expect(saved).not.toContain("New page");
    report.stop();
    report.record("HTML loaded");
    expect(saved).toBe("");
    expect(report.snapshot()).toBe("");
  });

  it("works in memory when browser storage is unavailable", () => {
    const fail = () => {
      throw Error("storage unavailable");
    };
    const report = createReport({ getItem: fail, setItem: fail, removeItem: fail });
    report.record("Frame starting");
    expect(report.snapshot()).toContain("Frame starting");
    report.stop();
    expect(report.snapshot()).toBe("");
  });

  it("leaves response bodies untouched and never includes user input or URLs", async () => {
    vi.stubGlobal("location", { pathname: "/i/private", search: "?diagnostics=1" });
    vi.stubGlobal("window", { addEventListener: vi.fn() });
    const report = startViewerDiagnostics();
    const redirected = new Response("private", { headers: { "Content-Type": "text/html" } });
    Object.defineProperties(redirected, {
      redirected: { value: true },
      url: { value: "https://example.invalid/private" },
    });
    const error = new Error("private");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(redirected)
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockRejectedValueOnce(error),
    );
    expect(await viewerFetch("/api/me")).toBe(redirected);
    expect(redirected.bodyUsed).toBe(false);
    await viewerFetch("/api/config");
    await expect(viewerFetch("/api/items/private/versions/private/render")).rejects.toBe(error);
    const text = report?.snapshot() ?? "";
    for (const label of [
      "Session check",
      "Request redirected",
      "Unexpected HTML",
      "Sign-in required",
      "Render request",
      "Network error",
    ])
      expect(text).toContain(label);
    expect(text).not.toMatch(/private|https|example|api\//);
    report?.stop();
  });
});
