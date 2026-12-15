import { useEffect } from "react";

export const APP_TITLE = "NuDocs Hub";

/** The browser tab's title for a page: "<name> · NuDocs Hub", or the app name alone. */
export function documentTitle(name: string | null | undefined, brandName = APP_TITLE): string {
  const app = brandName.trim() || APP_TITLE;
  const trimmed = name?.trim();
  return trimmed ? `${trimmed} · ${app}` : app;
}

/** Sets the tab title while the page is mounted, and puts the app name back on unmount. */
export function useDocumentTitle(name: string | null | undefined, brandName = APP_TITLE): void {
  useEffect(() => {
    const app = brandName.trim() || APP_TITLE;
    document.title = documentTitle(name, app);
    return () => {
      document.title = app;
    };
  }, [name, brandName]);
}
