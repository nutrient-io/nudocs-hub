// Invited External Guests — hard isolation, static-only HTML, DOCX/XLSX inline /pdf
// previews, server-side allow_download guard, light-first Nutrient chrome, download policy,
// watermark rendering, owner-only creation/revocation, zero raw tokens in Postgres, and cleanup.

import {
  type DataClass,
  type ItemKind,
  type RenditionProducer,
  RenditionProducerError,
} from "@artifact-hub/core";
import { describe, expect, it, vi } from "vitest";
import * as renderer from "../src/render-html.js";
import {
  DOCX_BYTES,
  devAgent,
  email,
  json,
  makeHub,
  multipart,
  PDF_BYTES,
  session,
  useTestDatabase,
  XLSX_BYTES,
} from "./helpers.js";

const t = useTestDatabase();

function makeFakePdfProducer(
  opts: {
    onProduce?: (input: { itemKind: ItemKind; kind: string; signal?: AbortSignal }) => Promise<Uint8Array>;
  } = {},
): { producer: RenditionProducer; calls: number } {
  const state = { calls: 0 };
  const producer: RenditionProducer = {
    producer: "fake_pdf_preview",
    producerVersion: "1",
    supports(itemKind, kind) {
      return kind === "pdf" && (itemKind === "docx" || itemKind === "xlsx");
    },
    async produce(input) {
      state.calls++;
      const bytes = opts.onProduce ? await opts.onProduce(input) : PDF_BYTES;
      return { bytes, mediaType: "application/pdf" };
    },
  };
  return {
    producer,
    get calls() {
      return state.calls;
    },
  };
}

async function publishBinary(
  hub: ReturnType<typeof makeHub>,
  user: string,
  opts: { kind: "pdf" | "docx" | "xlsx"; title: string; bytes: Uint8Array; dataClass?: DataClass },
): Promise<{ id: string; current_version_id: string }> {
  const ext = opts.kind;
  const mime =
    opts.kind === "pdf"
      ? "application/pdf"
      : opts.kind === "docx"
        ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const res = await hub.app.request(
    "/api/items",
    multipart(
      {
        kind: opts.kind,
        title: opts.title,
        ...(opts.dataClass ? { data_class: opts.dataClass } : {}),
        file: new File([opts.bytes as Uint8Array<ArrayBuffer>], `doc.${ext}`, { type: mime }),
      },
      session(user),
    ),
  );
  expect(res.status, `publish ${opts.kind}`).toBe(201);
  const body = (await res.json()) as { item: { id: string; current_version_id: string } };
  return body.item;
}

describe("W3.1 + N16 invited external guests", () => {
  it("charges every shared preview before loading bytes and frees capacity after refusal", async () => {
    const hub = makeHub(t.db);
    const owner = session(email("preview-budget"));
    const published = await hub.app.request(
      "/api/items",
      json("POST", { kind: "html", title: "Report", html: "x".repeat(5 * 1024 * 1024) }, owner),
    );
    expect(published.status).toBe(201);
    const { item } = (await published.json()) as { item: { id: string } };
    const invite = await hub.app.request(
      `/api/items/${item.id}/guests`,
      json("POST", { email: "review@partner.example", allow_download: false }, owner),
    );
    expect(invite.status).toBe(201);
    const path = new URL(((await invite.json()) as { url: string }).url).pathname;
    const api = `/api/guest/${path.slice(3)}/render`;
    const reads = vi.spyOn(hub.blobs, "get");
    let finish = () => {};
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let started = 0;
    const render = vi.spyOn(renderer, "prepareHubHtml").mockImplementation(async () => {
      if (++started <= 12) await held;
      throw new renderer.HtmlRenderError("busy");
    });
    const pending = Array.from({ length: 12 }, () => hub.app.request(api));
    try {
      await vi.waitFor(() => expect(started).toBe(12), { timeout: 10_000 });
      const member = `/api/items/${item.id}/versions/current/render`;
      const reserve = vi.spyOn(renderer, "reservePreviewInput");
      const more = [hub.app.request(api), hub.app.request(path), hub.app.request(member, { headers: owner })];
      await vi.waitFor(() => expect(reserve).toHaveBeenCalledTimes(3));
      expect(reads).toHaveBeenCalledTimes(12);
      finish();
      await Promise.all(pending);
      const [guest, shell, signedIn] = await Promise.all(more);
      expect(guest?.status).toBe(503);
      expect(await shell?.text()).toContain('data-state="fallback"');
      expect(signedIn?.status).toBe(503);
      expect(reads).toHaveBeenCalledTimes(15);
      reserve.mockRestore();
    } finally {
      finish();
      await Promise.allSettled(pending);
      reads.mockRestore();
      render.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("offers a safe retry for temporary preview failures without changing guest download policy", async () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const hub = makeHub(t.db, {}, { log });
    const owner = session(email("busy-guest"));
    const published = await hub.app.request(
      "/api/items",
      json("POST", { kind: "html", title: "Report", html: "<p>Private text</p>" }, owner),
    );
    expect(published.status).toBe(201);
    const { item } = (await published.json()) as { item: { id: string } };
    for (const allowDownload of [false, true]) {
      const invite = await hub.app.request(
        `/api/items/${item.id}/guests`,
        json(
          "POST",
          { email: `guest-${allowDownload}@partner.example`, allow_download: allowDownload },
          owner,
        ),
      );
      expect(invite.status).toBe(201);
      const { url } = (await invite.json()) as { url: string };
      const path = new URL(url).pathname;
      const api = `/api/guest/${path.slice(3)}`;
      const fail = vi
        .spyOn(renderer, "prepareHubHtml")
        .mockRejectedValue(new renderer.HtmlRenderError("timeout"));
      log.warn.mockClear();
      try {
        const response = await hub.app.request(`${api}/render`);
        expect(response.status).toBe(503);
        expect(response.headers.get("retry-after")).toBe("5");
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual({
          error: {
            code: "unavailable",
            message: "HTML preview temporarily unavailable. Try again in a moment.",
          },
        });
        const page = await hub.app.request(path);
        expect(page.status).toBe(200);
        expect(page.headers.get("cache-control")).toContain("no-store");
        expect(page.headers.get("content-security-policy")).toContain("script-src 'none'");
        const body = await page.text();
        expect(body).toContain('data-state="fallback"');
        expect(body).toContain(`href="${path}">Try again</a>`);
        expect(body).not.toMatch(/Private text|<iframe|srcdoc=|cannot_render_static|timeout/);
        const download = `${api}/content?download=1`;
        expect(body.includes(download)).toBe(allowDownload);
        expect((await hub.app.request(download)).status).toBe(allowDownload ? 200 : 403);
        expect(log.warn.mock.calls).toEqual(Array(2).fill(["hub: HTML preview unavailable (timeout)"]));
        expect(log.error).not.toHaveBeenCalled();
        fail.mockRejectedValue(new renderer.HtmlRenderError("input_limit"));
        const oversized = await hub.app.request(`${api}/render`);
        expect(oversized.status).toBe(413);
        expect(oversized.headers.has("retry-after")).toBe(false);
        const fallback = await (await hub.app.request(path)).text();
        expect(fallback).not.toMatch(/Try again|Private text|<iframe/);
        expect(fallback.includes(download)).toBe(allowDownload);
      } finally {
        fail.mockRestore();
      }
    }
  });

  it("shows a safe guest fallback on static refusal but returns 422 from the render API", async () => {
    const hub = makeHub(t.db);
    const owner = session(email("deep-guest"));
    const published = await hub.app.request(
      "/api/items",
      json(
        "POST",
        { kind: "html", title: "Deep report", html: `${"<section>".repeat(1_025)}Private text` },
        owner,
      ),
    );
    expect(published.status).toBe(201);
    const { item } = (await published.json()) as { item: { id: string } };
    for (const allowDownload of [false, true]) {
      const invite = await hub.app.request(
        `/api/items/${item.id}/guests`,
        json(
          "POST",
          { email: `reader-${allowDownload}@partner.example`, allow_download: allowDownload },
          owner,
        ),
      );
      expect(invite.status).toBe(201);
      const { url } = (await invite.json()) as { url: string };
      const token = new URL(url).pathname.split("/g/")[1];
      const response = await hub.app.request(`/api/guest/${token}/render`);
      expect(response.status).toBe(422);
      expect(response.headers.has("retry-after")).toBe(false);
      expect(await response.json()).toEqual({
        error: { code: "cannot_render_static", message: "this artifact cannot be displayed in static mode" },
      });
      const page = await hub.app.request(`/g/${token}`);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(page.headers.get("cache-control")).toContain("no-store");
      expect(page.headers.get("content-security-policy")).toContain("script-src 'none'");
      const body = await page.text();
      expect(body).toContain('data-state="fallback"');
      expect(body).not.toContain("Try again");
      expect(body).not.toMatch(/Private text|<iframe|srcdoc=|cannot_render_static/);
      const download = `/api/guest/${token}/content?download=1`;
      expect(body.includes(download)).toBe(allowDownload);
      expect((await hub.app.request(download)).status).toBe(allowDownload ? 200 : 403);
    }
  });

  it("does not hand over a preview after the guest link was revoked during the read", async () => {
    const hub = makeHub(t.db);
    const owner = session(email("revoke-html"));
    const pub = await hub.app.request(
      "/api/items",
      json("POST", { kind: "html", title: "Private", html: "<p>Private text</p>" }, owner),
    );
    const { item } = (await pub.json()) as { item: { id: string } };
    const base = `/api/items/${item.id}/guests`;
    const inviteRes = await hub.app.request(base, json("POST", { email: "reader@partner.example" }, owner));
    expect(inviteRes.status).toBe(201);
    const { url, invite } = (await inviteRes.json()) as { url: string; invite: { id: string } };
    const read = hub.blobs.get.bind(hub.blobs);
    vi.spyOn(hub.blobs, "get").mockImplementationOnce(async (ref) => {
      const bytes = await read(ref);
      const revoked = await hub.app.request(`${base}/${invite.id}`, { method: "DELETE", headers: owner });
      expect(revoked.status).toBe(200);
      return bytes;
    });
    const page = await hub.app.request(new URL(url).pathname);
    expect(page.status).toBe(404);
    expect(await page.text()).not.toContain("Private text");
  });

  it("enforces owner-only creation, static-only HTML, light-first Nutrient chrome, zero internal leakage, download controls, and revocation", async () => {
    const hub = makeHub(t.db);
    const alice = email("alice-g");
    const bob = email("bob-g");
    await hub.app.request("/api/me", { headers: session(bob) });

    // Alice publishes an interactive HTML artifact with a <script> tag, shared internally with Bob.
    const pub = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Board Update Q4",
          html: "<html><body><h1>Revenue</h1><script>window.__hacked = 1;</script></body></html>",
          share: { people: [{ email: bob, role: "editor" }] },
        },
        session(alice),
      ),
    );
    expect(pub.status).toBe(201);
    const { item } = (await pub.json()) as { item: { id: string } };

    // Non-owner (Bob) and agent tokens are refused (403) when trying to create guest links.
    const bobAttempt = await hub.app.request(
      `/api/items/${item.id}/guests`,
      json("POST", { email: "external@partner.example" }, session(bob)),
    );
    expect(bobAttempt.status).toBe(403);

    const agent = devAgent(alice, ["read", "share"]);
    const agentAttempt = await hub.app.request(
      `/api/cli/items/${item.id}/guests`,
      json("POST", { email: "external@partner.example" }, agent),
    );
    expect(agentAttempt.status).toBe(403);

    // Owner creates an external guest link with watermark & download disabled.
    const createdRes = await hub.app.request(
      `/api/items/${item.id}/guests`,
      json(
        "POST",
        {
          email: "External.Partner@Example.COM",
          display_name: "External Partner",
          expires_in_days: 7,
          allow_download: false,
          watermark_text: "CONFIDENTIAL — PARTNER",
        },
        session(alice),
      ),
    );
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as {
      invite: { id: string; email: string; allow_download: boolean; status: string; expires_at: string };
      url: string;
    };
    expect(created.invite.email).toBe("external.partner@example.com");
    expect(created.invite.allow_download).toBe(false);
    expect(created.invite.status).toBe("active");
    const rawToken = decodeURIComponent(created.url.split("/g/")[1] ?? "");
    expect(rawToken.startsWith("ahg_")).toBe(true);

    // Zero raw tokens stored in Postgres: only 64-hex SHA-256 hash.
    const dbRows = await t.handle.sql`SELECT token_hash FROM guest_invites WHERE id = ${created.invite.id}`;
    expect(dbRows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(dbRows[0]?.token_hash).not.toContain(rawToken);

    // Guest loads isolated /g/:token page: zero internal SPA, zero scripts, light-first Nutrient chrome,
    // watermark, expiry, and zero owner/org leakage.
    const pageRes = await hub.app.request(`/g/${encodeURIComponent(rawToken)}`);
    expect(pageRes.status).toBe(200);
    const csp = pageRes.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(pageRes.headers.get("x-frame-options")).toBe("DENY");
    expect(pageRes.headers.get("referrer-policy")).toBe("no-referrer");
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain("Board Update Q4");
    expect(pageHtml).toContain("Shared via NuDocs Hub");
    expect(pageHtml).toContain("Powered by NuDocs Hub");
    expect(pageHtml).not.toContain("Shared via Nutrient");
    expect(pageHtml).not.toContain("Powered by Nutrient");
    expect(pageHtml).toContain(`Expires ${created.invite.expires_at.slice(0, 10)}`);
    expect(pageHtml).toContain("CONFIDENTIAL — PARTNER");
    expect(pageHtml).toContain("background: #f8f9fb");
    expect(pageHtml).not.toContain("#0b1020");
    expect(pageHtml).toContain('sandbox=""');
    expect(pageHtml).not.toContain(alice);
    expect(pageHtml).not.toContain(bob);
    expect(pageHtml).not.toContain("/assets/");
    expect(pageHtml).not.toContain("__hacked");

    // Guest loads /api/guest/:token/item: strictly scoped metadata only (zero owner, org_id, grants).
    const metaRes = await hub.app.request(`/api/guest/${encodeURIComponent(rawToken)}/item`);
    expect(metaRes.status).toBe(200);
    const metaBody = (await metaRes.json()) as Record<string, unknown>;
    expect(Object.keys(metaBody).sort()).toEqual(["guest", "item"]);
    const metaJson = JSON.stringify(metaBody);
    expect(metaJson).not.toContain(alice);
    expect(metaJson).not.toContain(bob);
    expect(metaJson).not.toContain("org_id");

    // Guest loads /api/guest/:token/render: strictly static mode with scripts stripped.
    const renderRes = await hub.app.request(`/api/guest/${encodeURIComponent(rawToken)}/render`);
    expect(renderRes.status).toBe(200);
    const renderBody = (await renderRes.json()) as { render_mode: string; html: string };
    expect(renderBody.render_mode).toBe("static");
    expect(renderBody.html).not.toContain("__hacked");

    // Download is refused (403) when allow_download is false.
    const dlRefused = await hub.app.request(`/api/guest/${encodeURIComponent(rawToken)}/content?download=1`);
    expect(dlRefused.status).toBe(403);

    // HARD ISOLATION PROOF: Guest token cannot authenticate to ANY internal endpoint!
    for (const internalPath of [
      "/api/me",
      "/api/items",
      `/api/items/${item.id}`,
      "/api/collections",
      "/api/people?q=alice",
      "/mcp",
    ]) {
      const probe = await hub.app.request(internalPath, { headers: { Authorization: `Bearer ${rawToken}` } });
      expect(probe.status, `guest token must be 401 on ${internalPath}`).toBe(401);
    }

    // Second invite with allow_download: true permits attachment download.
    const dlInviteRes = await hub.app.request(
      `/api/items/${item.id}/guests`,
      json("POST", { email: "dl@partner.example", allow_download: true }, session(alice)),
    );
    expect(dlInviteRes.status).toBe(201);
    const dlInvite = (await dlInviteRes.json()) as { invite: { id: string }; url: string };
    const dlToken = decodeURIComponent(dlInvite.url.split("/g/")[1] ?? "");
    const dlOk = await hub.app.request(`/api/guest/${encodeURIComponent(dlToken)}/content?download=1`);
    expect(dlOk.status).toBe(200);
    expect(dlOk.headers.get("content-disposition")).toContain("attachment");

    // Revoking immediately invalidates the guest link with uniform 404.
    const rev = await hub.app.request(`/api/items/${item.id}/guests/${created.invite.id}`, {
      method: "DELETE",
      headers: session(alice),
    });
    expect(rev.status).toBe(200);
    expect((await hub.app.request(`/g/${encodeURIComponent(rawToken)}`)).status).toBe(404);
    expect((await hub.app.request(`/api/guest/${encodeURIComponent(rawToken)}/item`)).status).toBe(404);
    expect((await hub.app.request(`/api/guest/${encodeURIComponent(rawToken)}/preview`)).status).toBe(404);

    // Deleting the item removes all remaining guest_invites and invalidates them immediately.
    const delItem = await hub.app.request(`/api/items/${item.id}`, {
      method: "DELETE",
      headers: session(alice),
    });
    expect(delItem.status).toBe(200);
    expect((await hub.app.request(`/g/${encodeURIComponent(dlToken)}`)).status).toBe(404);
    const remaining = await t.handle
      .sql`SELECT count(*)::int AS n FROM guest_invites WHERE item_id = ${item.id}`;
    expect(remaining[0]?.n).toBe(0);
  });

  it("refuses allow_download: false on DOCX/XLSX when no server preview is configured, and accepts allow_download: true", async () => {
    const hub = makeHub(t.db);
    const alice = email("alice-nodws");

    // /api/config reports empty guest_previews when no PDF rendition producer is configured.
    const cfgRes = await hub.app.request("/api/config", { headers: session(alice) });
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as { guest_previews: { docx: string[]; xlsx: string[] } };
    expect(cfg.guest_previews).toEqual({ docx: [], xlsx: [] });

    for (const spec of [
      { kind: "docx" as const, title: "Partner Proposal", bytes: DOCX_BYTES },
      { kind: "xlsx" as const, title: "Q4 Model", bytes: XLSX_BYTES },
    ]) {
      const item = await publishBinary(hub, alice, spec);

      // View-only (allow_download: false) is refused 400 with audited denial.
      const refused = await hub.app.request(
        `/api/items/${item.id}/guests`,
        json("POST", { email: "ext@partner.example", allow_download: false }, session(alice)),
      );
      expect(refused.status, `${spec.kind} allow_download:false`).toBe(400);
      const deniedAudits = await t.handle.sql`
        SELECT reason FROM audit_events
        WHERE item_id = ${item.id} AND action = 'guest.invite' AND outcome = 'denied'
      `;
      expect(deniedAudits.map((r) => r.reason)).toContain("preview_not_configured");

      // With allow_download: true it succeeds and renders the light-first download card.
      const ok = await hub.app.request(
        `/api/items/${item.id}/guests`,
        json("POST", { email: "ext@partner.example", allow_download: true }, session(alice)),
      );
      expect(ok.status, `${spec.kind} allow_download:true`).toBe(201);
      const created = (await ok.json()) as { url: string };
      const rawToken = decodeURIComponent(created.url.split("/g/")[1] ?? "");

      const pageRes = await hub.app.request(`/g/${encodeURIComponent(rawToken)}`);
      expect(pageRes.status).toBe(200);
      const html = await pageRes.text();
      expect(html).toContain('data-state="fallback"');
      expect(html).toContain("Shared via NuDocs Hub");
      expect(html).toContain("Powered by NuDocs Hub");
      expect(html).toContain(`/api/guest/${encodeURIComponent(rawToken)}/content?download=1`);

      // Direct /preview call returns 501 not_configured.
      const prevRes = await hub.app.request(`/api/guest/${encodeURIComponent(rawToken)}/preview`);
      expect(prevRes.status).toBe(501);
      expect(await prevRes.json()).toMatchObject({ status: "not_configured" });
    }
  });

  it("renders inline /pdf previews for DOCX & XLSX with allow_download: false, audits guest.open, enforces data-class gating and same-origin framing, and revokes cleanly", async () => {
    const fake = makeFakePdfProducer();
    const hub = makeHub(
      t.db,
      {},
      {
        renditions: {
          // Intentionally include `customer` on the route to verify guestPreviewDataClasses strips it.
          routes: [{ producer: fake.producer, dataClasses: ["working", "customer"] }],
        },
      },
    );
    const alice = email("alice-prev");

    // /api/config exposes `working` only (never `customer`).
    const cfgRes = await hub.app.request("/api/config", { headers: session(alice) });
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as { guest_previews: { docx: string[]; xlsx: string[] } };
    expect(cfg.guest_previews).toEqual({ docx: ["working"], xlsx: ["working"] });

    // 1. Working DOCX & XLSX: allow_download: false is ACCEPTED and renders inline PDF preview.
    for (const spec of [
      { kind: "docx" as const, title: "Mutual NDA", bytes: DOCX_BYTES },
      { kind: "xlsx" as const, title: "Pricing Sheet", bytes: XLSX_BYTES },
    ]) {
      const item = await publishBinary(hub, alice, { ...spec, dataClass: "working" });
      const createdRes = await hub.app.request(
        `/api/items/${item.id}/guests`,
        json(
          "POST",
          {
            email: "guest@partner.example",
            allow_download: false,
            watermark_text: "DO NOT DISTRIBUTE",
          },
          session(alice),
        ),
      );
      expect(createdRes.status, `${spec.kind} view-only invite`).toBe(201);
      const created = (await createdRes.json()) as { invite: { id: string }; url: string };
      const rawToken = decodeURIComponent(created.url.split("/g/")[1] ?? "");

      // GET /g/:token builds/checks preview without double-auditing guest.open and renders iframe.
      const pageRes = await hub.app.request(`/g/${encodeURIComponent(rawToken)}`);
      expect(pageRes.status).toBe(200);
      expect(pageRes.headers.get("content-security-policy")).toContain("script-src 'none'");
      expect(pageRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      const pageHtml = await pageRes.text();
      expect(pageHtml).toContain(`src="/api/guest/${encodeURIComponent(rawToken)}/preview"`);
      expect(pageHtml).toContain("Shared via NuDocs Hub");
      expect(pageHtml).toContain("Powered by NuDocs Hub");
      expect(pageHtml).toContain("DO NOT DISTRIBUTE");
      expect(pageHtml).toContain("View only");
      expect(pageHtml).not.toContain(alice);

      const opensBeforePreview = await t.handle.sql`
        SELECT count(*)::int AS n FROM audit_events WHERE item_id = ${item.id} AND action = 'guest.open'
      `;
      expect(opensBeforePreview[0]?.n).toBe(0);

      // GET /api/guest/:token/preview delivers PDF inline with same-origin framing headers and audits guest.open.
      const previewRes = await hub.app.request(`/api/guest/${encodeURIComponent(rawToken)}/preview`);
      expect(previewRes.status).toBe(200);
      expect(previewRes.headers.get("content-type")).toBe("application/pdf");
      expect(previewRes.headers.get("content-disposition")).toContain("inline");
      expect(previewRes.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
      expect(previewRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(previewRes.headers.get("cross-origin-resource-policy")).toBe("same-origin");
      expect(previewRes.headers.get("cache-control")).toBe("no-store");
      expect(new Uint8Array(await previewRes.arrayBuffer())).toEqual(PDF_BYTES);

      const opensAfterPreview = await t.handle.sql`
        SELECT action, outcome, detail FROM audit_events
        WHERE item_id = ${item.id} AND action = 'guest.open'
      `;
      expect(opensAfterPreview).toHaveLength(1);
      expect(opensAfterPreview[0]?.outcome).toBe("allowed");
      expect(opensAfterPreview[0]?.detail).toMatchObject({
        inviteId: created.invite.id,
        rendition: "pdf",
        producer: "fake_pdf_preview",
      });

      // Download endpoint is still refused (403) because allow_download is false.
      expect(
        (await hub.app.request(`/api/guest/${encodeURIComponent(rawToken)}/content?download=1`)).status,
      ).toBe(403);
      expect((await hub.app.request(`/api/guest/${encodeURIComponent(rawToken)}/content`)).status).toBe(403);

      // Hard isolation: guest token cannot access internal routes.
      expect(
        (
          await hub.app.request(`/api/items/${item.id}/versions/current/pdf`, {
            headers: { Authorization: `Bearer ${rawToken}` },
          })
        ).status,
      ).toBe(401);

      // After revocation, both /g/:token and /api/guest/:token/preview immediately answer 404.
      const rev = await hub.app.request(`/api/items/${item.id}/guests/${created.invite.id}`, {
        method: "DELETE",
        headers: session(alice),
      });
      expect(rev.status).toBe(200);
      expect((await hub.app.request(`/g/${encodeURIComponent(rawToken)}`)).status).toBe(404);
      expect((await hub.app.request(`/api/guest/${encodeURIComponent(rawToken)}/preview`)).status).toBe(404);
    }

    // 2. Confidential DOCX when route only allows `working`:
    //    - allow_download: false is refused (400)
    //    - allow_download: true is accepted, /g/:token shows fallback card, and /preview returns 403
    //      without calling the producer or leaking the data class name.
    const confDocx = await publishBinary(hub, alice, {
      kind: "docx",
      title: "Board Confidential",
      bytes: DOCX_BYTES,
      dataClass: "confidential",
    });
    const callsBeforeConf = fake.calls;
    const confRefused = await hub.app.request(
      `/api/items/${confDocx.id}/guests`,
      json("POST", { email: "ext@partner.example", allow_download: false }, session(alice)),
    );
    expect(confRefused.status).toBe(400);

    const confAllowed = await hub.app.request(
      `/api/items/${confDocx.id}/guests`,
      json("POST", { email: "ext@partner.example", allow_download: true }, session(alice)),
    );
    expect(confAllowed.status).toBe(201);
    const confToken = decodeURIComponent(
      ((await confAllowed.json()) as { url: string }).url.split("/g/")[1] ?? "",
    );

    const confPage = await hub.app.request(`/g/${encodeURIComponent(confToken)}`);
    expect(confPage.status).toBe(200);
    const confHtml = await confPage.text();
    expect(confHtml).toContain('data-state="fallback"');
    expect(confHtml).not.toContain("/preview");

    const confPreview = await hub.app.request(`/api/guest/${encodeURIComponent(confToken)}/preview`);
    expect(confPreview.status).toBe(403);
    const confPreviewBody = (await confPreview.json()) as { status: string; reason: string };
    expect(confPreviewBody.status).toBe("refused");
    expect(confPreviewBody.reason).not.toContain("confidential");
    expect(fake.calls).toBe(callsBeforeConf);

    const deniedBuild = await t.handle.sql`
      SELECT reason FROM audit_events
      WHERE item_id = ${confDocx.id} AND action = 'rendition.build' AND outcome = 'denied'
    `;
    expect(deniedBuild.map((r) => r.reason)).toContain("rendition_data_class");

    // 3. Inline PDF guest content also sets frame-ancestors 'self' + X-Frame-Options: SAMEORIGIN.
    const pdfItem = await publishBinary(hub, alice, {
      kind: "pdf",
      title: "Architecture Spec",
      bytes: PDF_BYTES,
      dataClass: "working",
    });
    const pdfInviteRes = await hub.app.request(
      `/api/items/${pdfItem.id}/guests`,
      json("POST", { email: "reader@partner.example", allow_download: false }, session(alice)),
    );
    expect(pdfInviteRes.status).toBe(201);
    const pdfToken = decodeURIComponent(
      ((await pdfInviteRes.json()) as { url: string }).url.split("/g/")[1] ?? "",
    );
    const pdfInline = await hub.app.request(`/api/guest/${encodeURIComponent(pdfToken)}/content`);
    expect(pdfInline.status).toBe(200);
    expect(pdfInline.headers.get("content-type")).toBe("application/pdf");
    expect(pdfInline.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    expect(pdfInline.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(pdfInline.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });

  it("shows the pending preview card while a slow PDF build is in flight and sanitizes producer errors", async () => {
    let releaseBuild: (() => void) | undefined;
    const slowProducer = makeFakePdfProducer({
      onProduce: () =>
        new Promise<Uint8Array>((resolve) => {
          releaseBuild = () => resolve(PDF_BYTES);
        }),
    });
    const slowHub = makeHub(
      t.db,
      {},
      {
        renditions: {
          routes: [{ producer: slowProducer.producer, dataClasses: ["working"] }],
          waitMs: 40,
        },
      },
    );
    const alice = email("alice-pending");
    const docx = await publishBinary(slowHub, alice, {
      kind: "docx",
      title: "Slow Spec",
      bytes: DOCX_BYTES,
    });
    const inviteRes = await slowHub.app.request(
      `/api/items/${docx.id}/guests`,
      json("POST", { email: "guest@partner.example", allow_download: false }, session(alice)),
    );
    expect(inviteRes.status).toBe(201);
    const token = decodeURIComponent(((await inviteRes.json()) as { url: string }).url.split("/g/")[1] ?? "");

    // While build is still running past waitMs, /g/:token renders the pending state card.
    const pendingPage = await slowHub.app.request(`/g/${encodeURIComponent(token)}`);
    expect(pendingPage.status).toBe(200);
    const pendingHtml = await pendingPage.text();
    expect(pendingHtml).toContain('data-state="preview-pending"');
    expect(pendingHtml).toContain("Preparing your preview");
    expect(pendingHtml).toContain("Refresh preview");
    expect(pendingHtml).toContain(`/g/${encodeURIComponent(token)}`);

    // And /api/guest/:token/preview answers 202 pending.
    const pendingApi = await slowHub.app.request(`/api/guest/${encodeURIComponent(token)}/preview`);
    expect(pendingApi.status).toBe(202);
    expect(await pendingApi.json()).toMatchObject({ status: "pending" });

    // Once the slow build completes, both /g/:token and /api/guest/:token/preview become ready.
    releaseBuild?.();
    let readyApi = await slowHub.app.request(`/api/guest/${encodeURIComponent(token)}/preview`);
    for (let attempt = 0; attempt < 40 && readyApi.status === 202; attempt++) {
      await new Promise((r) => setTimeout(r, 50));
      readyApi = await slowHub.app.request(`/api/guest/${encodeURIComponent(token)}/preview`);
    }
    expect(readyApi.status).toBe(200);
    expect(new Uint8Array(await readyApi.arrayBuffer())).toEqual(PDF_BYTES);

    // Producer errors never leak internal credentials/auth/quota messages to external guests.
    const failingProducer = makeFakePdfProducer({
      onProduce: async () => {
        throw new RenditionProducerError("fake_pdf_preview", "auth", 401, "internal DWS secret key rejected");
      },
    });
    const failHub = makeHub(
      t.db,
      {},
      {
        renditions: {
          routes: [{ producer: failingProducer.producer, dataClasses: ["working"] }],
        },
      },
    );
    const failDocx = await publishBinary(failHub, alice, {
      kind: "docx",
      title: "Broken Spec",
      bytes: DOCX_BYTES,
    });
    const failInv = await failHub.app.request(
      `/api/items/${failDocx.id}/guests`,
      json("POST", { email: "guest@partner.example", allow_download: false }, session(alice)),
    );
    expect(failInv.status).toBe(201);
    const failToken = decodeURIComponent(
      ((await failInv.json()) as { url: string }).url.split("/g/")[1] ?? "",
    );

    const failPreview = await failHub.app.request(`/api/guest/${encodeURIComponent(failToken)}/preview`);
    expect(failPreview.status).toBe(503);
    const failBody = (await failPreview.json()) as { status: string; reason: string };
    expect(failBody.status).toBe("failed");
    expect(failBody.reason).not.toContain("auth");
    expect(failBody.reason).not.toContain("credentials");
    expect(failBody.reason).not.toContain("secret");

    const failPage = await failHub.app.request(`/g/${encodeURIComponent(failToken)}`);
    expect(failPage.status).toBe(200);
    expect(await failPage.text()).toContain('data-state="fallback"');
  });

  it("refuses to serve a superseded version when a replacement lands mid-build, and skips blob reads when /g/:token checks cached readiness", async () => {
    let firstStartedResolve: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedResolve = resolve;
    });
    let releaseFirst: (() => void) | undefined;
    let buildNum = 0;
    const v1Pdf = new Uint8Array([...PDF_BYTES, 0x01]);
    const v2Pdf = new Uint8Array([...PDF_BYTES, 0x02]);

    const fake = makeFakePdfProducer({
      onProduce: async () => {
        buildNum++;
        if (buildNum === 1) {
          firstStartedResolve?.();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return v1Pdf;
        }
        return v2Pdf;
      },
    });
    const hub = makeHub(
      t.db,
      {},
      {
        renditions: {
          routes: [{ producer: fake.producer, dataClasses: ["working"] }],
        },
      },
    );
    const alice = email("alice-race");
    const v1 = await publishBinary(hub, alice, {
      kind: "docx",
      title: "Contract Draft",
      bytes: DOCX_BYTES,
    });
    const inviteRes = await hub.app.request(
      `/api/items/${v1.id}/guests`,
      json("POST", { email: "ext@partner.example", allow_download: false }, session(alice)),
    );
    expect(inviteRes.status).toBe(201);
    const token = decodeURIComponent(((await inviteRes.json()) as { url: string }).url.split("/g/")[1] ?? "");

    // Start preview request for v1, pause inside producer, and publish v2 before v1 finishes.
    const inFlightPreview = hub.app.request(`/api/guest/${encodeURIComponent(token)}/preview`);
    await firstStarted;

    const v2Res = await hub.app.request(
      `/api/items/${v1.id}/versions`,
      multipart(
        {
          file: new File([DOCX_BYTES as Uint8Array<ArrayBuffer>], "doc-v2.docx", {
            type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          }),
        },
        session(alice),
      ),
    );
    expect(v2Res.status).toBe(201);
    const { version: v2 } = (await v2Res.json()) as { version: { id: string } };
    expect(v2.id).not.toBe(v1.current_version_id);

    releaseFirst?.();
    const firstResp = await inFlightPreview;
    // Superseded v1 bytes must NOT be delivered (202 pending) and must NOT record guest.open for v1.
    expect(firstResp.status).toBe(202);
    expect(await firstResp.json()).toMatchObject({ status: "pending" });
    const v1Opens = await t.handle.sql`
      SELECT version_id FROM audit_events WHERE item_id = ${v1.id} AND action = 'guest.open'
    `;
    expect(v1Opens).toHaveLength(0);

    // Subsequent request builds and delivers v2, auditing guest.open for v2.
    const secondResp = await hub.app.request(`/api/guest/${encodeURIComponent(token)}/preview`);
    expect(secondResp.status).toBe(200);
    expect(new Uint8Array(await secondResp.arrayBuffer())).toEqual(v2Pdf);
    const v2Opens = await t.handle.sql`
      SELECT version_id FROM audit_events WHERE item_id = ${v1.id} AND action = 'guest.open'
    `;
    expect(v2Opens).toHaveLength(1);
    expect(v2Opens[0]?.version_id).toBe(v2.id);

    // Once cached, GET /g/:token checks readiness via metadata only (0 blob reads), while
    // GET /api/guest/:token/preview reads the cached PDF blob once.
    const blobGetSpy = vi.spyOn(hub.blobs, "get");
    const shellResp = await hub.app.request(`/g/${encodeURIComponent(token)}`);
    expect(shellResp.status).toBe(200);
    expect(await shellResp.text()).toContain(`src="/api/guest/${encodeURIComponent(token)}/preview"`);
    expect(blobGetSpy).toHaveBeenCalledTimes(0);

    const cachedPreview = await hub.app.request(`/api/guest/${encodeURIComponent(token)}/preview`);
    expect(cachedPreview.status).toBe(200);
    expect(new Uint8Array(await cachedPreview.arrayBuffer())).toEqual(v2Pdf);
    expect(blobGetSpy).toHaveBeenCalledTimes(1);
    blobGetSpy.mockRestore();
  });

  it("honors custom BRAND_NAME and allows hiding guest footer attribution via FEATURE_GUEST_ATTRIBUTION=0 (including with DWS previews)", async () => {
    const fake = makeFakePdfProducer();
    const hub = makeHub(
      t.db,
      {
        BRAND_NAME: "Acme Docs",
        FEATURE_GUEST_ATTRIBUTION: "0",
      },
      {
        renditions: {
          routes: [{ producer: fake.producer, dataClasses: ["working"] }],
        },
      },
    );
    const alice = email("alice-brand");
    const item = await publishBinary(hub, alice, {
      kind: "docx",
      title: "Customer Brief",
      bytes: DOCX_BYTES,
      dataClass: "working",
    });

    const inviteRes = await hub.app.request(
      `/api/items/${item.id}/guests`,
      json("POST", { email: "ext@client.example", allow_download: false }, session(alice)),
    );
    expect(inviteRes.status).toBe(201);
    const token = decodeURIComponent(((await inviteRes.json()) as { url: string }).url.split("/g/")[1] ?? "");

    const pageRes = await hub.app.request(`/g/${encodeURIComponent(token)}`);
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).toContain("<title>Customer Brief — Shared via Acme Docs</title>");
    expect(html).toContain("Shared via Acme Docs");
    expect(html).not.toContain("Powered by NuDocs Hub");
    expect(html).not.toContain("Shared via Nutrient");
    expect(html).not.toContain("Powered by Nutrient");
  });
});
