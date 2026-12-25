// Self-contained, zero-JS isolated HTML shell for external guest links (`/g/:token`).
//
// Security invariants:
// - Never loads the internal SPA bundle or `/assets/*`.
// - Strict CSP (`default-src 'none'`, `script-src 'none'`, `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'none'`).
// - HTML artifacts are prepared in a worker in static mode and displayed inside
//   `<iframe sandbox="">` (zero scripts, zero forms, zero popups, zero bridge, zero connectors).
// - DOCX and XLSX artifacts render server-side `/pdf` snapshot renditions inline via
//   `/api/guest/:token/preview` when available, eliminating view-only dead ends.
// - Zero internal org metadata: never exposes org directory, owner email, comments, or internal routes.

import type { GuestItemAccess } from "@artifact-hub/core";

function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const KIND_DISPLAY: Record<GuestItemAccess["item"]["kind"], string> = {
  html: "Web page",
  pdf: "PDF",
  docx: "Word",
  xlsx: "Excel",
};

export type GuestPreviewStatus = "ready" | "pending" | "unavailable";

export function guestPageHeaders(): Record<string, string> {
  return {
    "Content-Security-Policy": [
      "default-src 'none'",
      "script-src 'none'",
      "style-src 'unsafe-inline'",
      "img-src 'self' data:",
      "frame-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'none'",
    ].join("; "),
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), display-capture=()",
    "Cache-Control": "no-store, no-transform",
  };
}

export function renderGuestPage(opts: {
  access: GuestItemAccess;
  rawToken: string;
  brandName?: string;
  showAttribution?: boolean;
  staticHtml?: string;
  retryHtml?: boolean;
  previewStatus?: GuestPreviewStatus;
}): string {
  const { access, rawToken, staticHtml, previewStatus } = opts;
  const brand = escHtml((opts.brandName ?? "NuDocs Hub").trim() || "NuDocs Hub");
  const showAttribution = opts.showAttribution ?? true;
  const title = escHtml(access.item.title);
  const kindDisplay = KIND_DISPLAY[access.item.kind];
  const expiresLabel = escHtml(access.expiresAt.toISOString().slice(0, 10));
  const guestLabel = escHtml(access.displayName || access.email);
  const encToken = encodeURIComponent(rawToken);
  const pageHref = `/g/${encToken}`;
  const downloadHref = `/api/guest/${encToken}/content?download=1`;
  const inlineHref = `/api/guest/${encToken}/content`;
  const previewHref = `/api/guest/${encToken}/preview`;

  const watermarkHtml = access.watermarkText
    ? `<div class="watermark" aria-hidden="true">${Array.from(
        { length: 12 },
        () => `<span>${escHtml(access.watermarkText ?? "")}</span>`,
      ).join("")}</div>`
    : "";

  let stageHtml: string;
  if (access.item.kind === "html" && staticHtml !== undefined) {
    stageHtml = `<iframe class="frame" sandbox="" referrerpolicy="no-referrer" title="${title}" srcdoc="${escHtml(staticHtml)}"></iframe>`;
  } else if (access.item.kind === "pdf") {
    stageHtml = `<iframe class="frame" referrerpolicy="no-referrer" title="${title}" src="${inlineHref}"></iframe>`;
  } else if ((access.item.kind === "docx" || access.item.kind === "xlsx") && previewStatus === "ready") {
    stageHtml = `<iframe class="frame" referrerpolicy="no-referrer" title="${title}" src="${previewHref}"></iframe>`;
  } else if ((access.item.kind === "docx" || access.item.kind === "xlsx") && previewStatus === "pending") {
    stageHtml = `<div class="card" data-state="preview-pending">
      <span class="card-eyebrow">${escHtml(kindDisplay)} preview</span>
      <h2>Preparing your preview</h2>
      <p>We are generating a read-only PDF preview for <strong>${title}</strong> (version ${access.item.versionNumber}). Refresh in a moment to view it here.</p>
      <div class="card-actions">
        <a class="btn primary" href="${pageHref}">Refresh preview</a>
        ${access.allowDownload ? `<a class="btn secondary" href="${downloadHref}">Download ${escHtml(kindDisplay)}</a>` : ""}
      </div>
    </div>`;
  } else if (access.item.kind === "html" && opts.retryHtml) {
    stageHtml = `<div class="card" data-state="fallback">
      <span class="card-eyebrow">Preview temporarily unavailable</span>
      <h2>${title}</h2>
      <p>We couldn't prepare this preview. Please try again in a moment.</p>
      <div class="card-actions">
        <a class="btn primary" href="${pageHref}">Try again</a>
        ${access.allowDownload ? `<a class="btn secondary" href="${downloadHref}">Download ${escHtml(kindDisplay)}</a>` : ""}
      </div>
    </div>`;
  } else {
    stageHtml = `<div class="card" data-state="fallback">
      <span class="card-eyebrow">${escHtml(kindDisplay)} document</span>
      <h2>${title}</h2>
      <p>Version ${access.item.versionNumber} was shared with you as an external guest.${access.item.kind === "html" && access.allowDownload ? " A preview is currently unavailable." : ""}</p>
      ${
        access.allowDownload
          ? `<div class="card-actions"><a class="btn primary" href="${downloadHref}">Download ${escHtml(kindDisplay)}</a></div>`
          : `<p class="muted">In-browser preview is currently unavailable and downloads are disabled for this guest link.</p>`
      }
    </div>`;
  }

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>${title} — Shared via ${brand}</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      background: #f8f9fb;
      color: #111827;
      -webkit-font-smoothing: antialiased;
    }
    body { display: flex; flex-direction: column; overflow: hidden; }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 10px 20px;
      background: #ffffff;
      border-bottom: 1px solid #e5e7eb;
      flex-shrink: 0;
    }
    .meta { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .brand-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      background: #f3f4f6;
      border: 1px solid #e5e7eb;
      color: #111827;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: -0.01em;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .brand-mark { display: block; color: #111827; flex-shrink: 0; }
    .title-group { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
    h1 {
      font-size: 15px;
      font-weight: 600;
      letter-spacing: -0.01em;
      margin: 0;
      color: #111827;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .sub { font-size: 12px; color: #525866; white-space: nowrap; }
    .actions { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
    .status-pill {
      display: inline-flex;
      align-items: center;
      padding: 4px 10px;
      border-radius: 999px;
      background: #f3f4f6;
      border: 1px solid #e5e7eb;
      color: #4b5563;
      font-size: 12px;
      font-weight: 500;
      white-space: nowrap;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 7px 14px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 500;
      text-decoration: none;
      white-space: nowrap;
      border: 1px solid #d1d5db;
      color: #111827;
      background: #ffffff;
    }
    .btn:hover { background: #f3f4f6; }
    .btn.primary { background: #111827; border-color: #111827; color: #ffffff; }
    .btn.primary:hover { background: #1f2937; }
    .btn.secondary { background: #ffffff; border-color: #d1d5db; color: #111827; }
    .stage {
      position: relative;
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #f8f9fb;
      overflow: hidden;
    }
    .frame { width: 100%; height: 100%; border: 0; background: #ffffff; }
    .card {
      max-width: 480px;
      width: calc(100% - 32px);
      padding: 28px 30px;
      border-radius: 14px;
      background: #ffffff;
      color: #111827;
      border: 1px solid #e5e7eb;
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.05), 0 8px 24px rgba(15, 23, 42, 0.04);
      text-align: center;
    }
    .card-eyebrow {
      display: inline-block;
      margin-bottom: 10px;
      padding: 2px 9px;
      border-radius: 999px;
      background: #f3f4f6;
      color: #4b5563;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.03em;
      text-transform: uppercase;
    }
    .card h2 { margin: 0 0 10px; font-size: 18px; font-weight: 600; color: #111827; letter-spacing: -0.01em; }
    .card p { margin: 0 0 18px; font-size: 14px; color: #4b5563; line-height: 1.55; }
    .card-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; }
    .muted { color: #6b7280; font-size: 13px; margin-bottom: 0; }
    .watermark {
      position: absolute;
      inset: 0;
      pointer-events: none;
      overflow: hidden;
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      grid-template-rows: repeat(4, 1fr);
      align-items: center;
      justify-items: center;
      opacity: 0.14;
      z-index: 10;
    }
    .watermark span {
      transform: rotate(-28deg);
      font-size: 20px;
      font-weight: 700;
      color: #0f172a;
      user-select: none;
      white-space: nowrap;
    }
    footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 7px 20px;
      background: #ffffff;
      border-top: 1px solid #e5e7eb;
      color: #6b7280;
      font-size: 12px;
      flex-shrink: 0;
    }
    .powered { display: inline-flex; align-items: center; gap: 6px; color: #6b7280; font-weight: 500; }
    .powered a { color: inherit; text-decoration: none; }
    .powered a:hover { color: #374151; text-decoration: underline; }
    @media (max-width: 720px) {
      header { flex-wrap: wrap; gap: 8px; padding: 10px 14px; }
      .sub:not(.pinned), .share-details { display: none; }
      .title-group { flex-direction: column; align-items: stretch; gap: 2px; }
      footer { flex-wrap: wrap; padding: 7px 14px; }
    }
  </style>
</head>
<body>
  <header>
    <div class="meta">
      <span class="brand-pill"><span>Shared via ${brand}</span></span>
      <div class="title-group">
        <h1>${title}</h1>
        <span class="sub${access.pinned ? " pinned" : ""}">${access.pinned ? "Pinned " : ""}v${access.item.versionNumber}<span class="share-details"> · Shared with ${guestLabel} · Expires ${expiresLabel}</span></span>
      </div>
    </div>
    <div class="actions">
      ${access.allowDownload ? `<a class="btn primary" href="${downloadHref}">Download</a>` : `<span class="status-pill">View only</span>`}
    </div>
  </header>
  <main class="stage">
    ${stageHtml}
    ${watermarkHtml}
  </main>
  <footer>
    ${showAttribution ? `<span class="powered"><a href="https://github.com/nutrient-io/nudocs-hub" target="_blank" rel="noopener noreferrer">Powered by NuDocs Hub</a></span>` : ""}
    <span>External guest view · Shared with ${guestLabel} · Expires ${expiresLabel}</span>
  </footer>
</body>
</html>`;
}
