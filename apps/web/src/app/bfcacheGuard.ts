// Forces a fresh hub request when a page is restored from browser back/forward cache
// (BFCache). Modern Chromium builds can restore `Cache-Control: no-store` documents from
// BFCache on Back/Forward navigation; reloading on `pageshow` with `event.persisted === true`
// ensures a person whose access was removed never sees previously rendered artifact content.

export interface BfcacheTarget {
  addEventListener(type: "pageshow", listener: (event: { persisted: boolean }) => void): void;
  removeEventListener(type: "pageshow", listener: (event: { persisted: boolean }) => void): void;
  location: { reload(): void };
}

export function installBfcacheReloadGuard(target: BfcacheTarget = window): () => void {
  const onPageShow = (event: { persisted: boolean }) => {
    if (event.persisted) {
      target.location.reload();
    }
  };
  target.addEventListener("pageshow", onPageShow);
  return () => target.removeEventListener("pageshow", onPageShow);
}
