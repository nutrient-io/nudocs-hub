// The hub inserts `<meta name="ah-config" content='{"authMode":…,"appOrigin":…}'>` as the
// first child of <head> on every page response (apps/hub/src/web.ts). It is read once, before
// the first API call, so the app knows which sign-in screen to show on a 401.

export interface PageConfig {
  authMode: "dev" | "oidc" | "cloudflare-access";
  appOrigin: string;
  brandName?: string;
}

export function parsePageConfig(content: string | null | undefined): PageConfig | null {
  if (!content) return null;
  try {
    const v = JSON.parse(content) as Partial<PageConfig>;
    if (
      (v.authMode === "dev" || v.authMode === "oidc" || v.authMode === "cloudflare-access") &&
      typeof v.appOrigin === "string"
    ) {
      return {
        authMode: v.authMode,
        appOrigin: v.appOrigin,
        ...(typeof v.brandName === "string" && v.brandName ? { brandName: v.brandName } : {}),
      };
    }
  } catch {
    // fall through
  }
  return null;
}

export function readPageConfig(doc: Document = document): PageConfig | null {
  return parsePageConfig(doc.querySelector('meta[name="ah-config"]')?.getAttribute("content"));
}
