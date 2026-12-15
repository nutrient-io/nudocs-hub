// The PDF viewer: DWS Viewer sessions through the hub, against a fake DWS (CI never calls DWS,
// C41). The session shape table, the route (access first, `view` only, agents refused), what
// DWS receives, /api/config and the page policy, quota and outage mapping, deletion with the
// item, and that the API key and session tokens never reach logs, errors, audit or config.

import { DwsViewerClient, purgeViewerDocuments, ROLES, reconcileViewerDocuments } from "@artifact-hub/core";
import { type FakeDws, startFakeDws } from "@artifact-hub/core/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AUTH_BREAKER_COOLDOWN_MS, sessionPermissions } from "../src/dws-viewer.js";
import {
  devAgent,
  email,
  FAKE_ENGINE_ORIGIN,
  type Hub,
  json,
  makeHub,
  multipart,
  PDF_BYTES,
  publishHtml,
  session,
  useTestDatabase,
} from "./helpers.js";

const t = useTestDatabase();

let fake: FakeDws;
beforeAll(async () => {
  fake = await startFakeDws();
});
afterAll(async () => {
  await fake.stop();
});
// Every test starts with no DWS copies on record: the file shares one database and the
// provider name `dws`, and copies opened within a session's lifetime are not evictable, so
// earlier tests' copies would otherwise fill the document cap of later ones.
beforeEach(async () => {
  await t.handle.sql`
    UPDATE viewer_documents
    SET state = 'deleted', deleted_at = now(), lease_id = NULL, lease_until = NULL,
        delete_requested_at = COALESCE(delete_requested_at, now()),
        delete_reason = COALESCE(delete_reason, 'test_reset')
    WHERE deleted_at IS NULL`;
  await t.handle.sql`DELETE FROM viewer_unknown_documents`;
});

interface Logs {
  lines: string[];
  log: { log: (l: string) => void; warn: (l: string) => void; error: (l: string) => void };
}
function logs(): Logs {
  const lines: string[] = [];
  const push = (l: string) => lines.push(String(l));
  return { lines, log: { log: push, warn: push, error: push } };
}

function hubWith(
  f: FakeDws,
  env: Record<string, string> = {},
  l: Logs = logs(),
  listing: { listPageSize?: number } = {},
  viewerNow?: () => number,
) {
  const client = new DwsViewerClient({ apiKey: f.apiKey, baseUrl: f.url, timeoutMs: 5_000, ...listing });
  const hub = makeHub(
    t.db,
    { DWS_API_KEY: f.apiKey, ...env },
    { dws: client, log: l.log, ...(viewerNow ? { viewerNow } : {}) },
  );
  return { hub, client, logs: l };
}

async function publishPdf(hub: Hub, who: string, title = "Report") {
  const res = await hub.app.request(
    "/api/items",
    multipart({ kind: "pdf", title, file: new Blob([PDF_BYTES]) }, session(who)),
  );
  if (res.status !== 201) throw new Error(`publish failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as { item: { id: string; current_version_id: string } };
}

async function share(hub: Hub, owner: string, itemId: string, people: { email: string; role: string }[]) {
  const res = await hub.app.request(`/api/items/${itemId}/share`, json("POST", { people }, session(owner)));
  if (res.status !== 200) throw new Error(`share failed: ${res.status}`);
}

const openSession = (
  hub: Hub,
  itemId: string,
  headers: Record<string, string>,
  version = "current",
  body?: unknown,
) => {
  const prefix = "X-Dev-Agent" in headers ? "/api/cli" : "/api";
  return hub.app.request(`${prefix}/items/${itemId}/versions/${version}/viewer-session`, {
    method: "POST",
    headers: { ...headers, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
};

async function audit(hub: Hub, owner: string, itemId: string) {
  const res = await hub.app.request(`/api/items/${itemId}/audit`, { headers: session(owner) });
  return (
    (await res.json()) as {
      events: { action: string; outcome: string; reason: string | null; detail: Record<string, unknown> }[];
    }
  ).events;
}

describe("the session shape", () => {
  it("is a pure function of role and purpose: view is read-only for every role; edit only for editor and owner, refused otherwise", () => {
    const table = Object.fromEntries(
      ROLES.map((role) => [
        role,
        {
          view: sessionPermissions(role, "view"),
          edit: (() => {
            try {
              return sessionPermissions(role, "edit");
            } catch (e) {
              return `refused: ${(e as Error).name}`;
            }
          })(),
        },
      ]),
    );
    expect(table).toEqual({
      viewer: { view: ["read"], edit: "refused: ForbiddenError" },
      commenter: { view: ["read"], edit: "refused: ForbiddenError" },
      editor: { view: ["read"], edit: ["read", "write", "download"] },
      owner: { view: ["read"], edit: ["read", "write", "download"] },
    });
    expect(() => sessionPermissions("none", "view")).toThrow();
  });
});

describe("POST /api/items/:id/versions/:versionId/viewer-session", () => {
  it("gives every role a read-only session for one document, sends DWS nothing personal, and ignores what the client asks for", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const people = { viewer: email("v"), commenter: email("c"), editor: email("e") };
    const { item } = await publishPdf(hub, owner);
    await share(
      hub,
      owner,
      item.id,
      Object.entries(people).map(([role, e]) => ({ email: e, role })),
    );
    const before = fake.sessions.length;
    const uploadsBefore = fake.uploads;
    for (const who of [owner, people.viewer, people.commenter, people.editor]) {
      // A client trying to ask for more: the body is ignored.
      const res = await openSession(hub, item.id, session(who), "current", {
        purpose: "edit",
        permissions: ["write"],
      });
      expect(res.status, who).toBe(200);
      const body = (await res.json()) as {
        kind: string;
        session: { token: string };
        expires_at: string;
        version_id: string;
      };
      expect(body.kind).toBe("pdf");
      expect(body.version_id).toBe(item.current_version_id);
      expect(body.session.token.split(".")).toHaveLength(3);
      expect(Object.keys(body.session)).toEqual(["token"]);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(fake.uploads - uploadsBefore).toBe(1);
    const sent = fake.sessions.slice(before).map((s) => s.json as Record<string, unknown>);
    expect(sent).toHaveLength(4);
    for (const body of sent) {
      expect(Object.keys(body).sort()).toEqual(["allowed_documents", "exp"]);
      const docs = body.allowed_documents as { document_id: string; permissions: string[] }[];
      expect(docs).toHaveLength(1);
      expect(docs[0]?.permissions).toEqual(["read"]);
      expect(Object.keys(docs[0] ?? {}).sort()).toEqual(["document_id", "permissions"]);
      expect(JSON.stringify(body)).not.toMatch(/@|nutrient\.io|Report|owner|user_id|collaboration|creator/);
    }
    // The upload carried the bytes and nothing else (no title, no file name).
    const upload = fake.requests.filter((r) => r.operation === "upload").at(-1);
    expect(upload).toMatchObject({
      bytes: PDF_BYTES.byteLength,
      contentType: "application/pdf",
      keyOk: true,
    });
    // Audited as item.open, allowed, with the provider and the permissions, after the session existed.
    const opens = (await audit(hub, owner, item.id)).filter((e) => e.action === "item.open");
    expect(opens).toHaveLength(4);
    for (const e of opens) {
      expect(e).toMatchObject({
        outcome: "allowed",
        detail: { viewer: "dws", provider: "dws", purpose: "view", permissions: ["read"] },
      });
    }
  });

  it("the session lasts DWS_SESSION_TTL_SECONDS (default one hour)", async () => {
    for (const [env, ttl] of [
      [{}, 3600],
      [{ DWS_SESSION_TTL_SECONDS: "120" }, 120],
    ] as const) {
      const { hub } = hubWith(fake, env);
      const owner = email("ttl");
      const { item } = await publishPdf(hub, owner);
      const t0 = Math.floor(Date.now() / 1000);
      const res = await openSession(hub, item.id, session(owner));
      const exp = (fake.sessions.at(-1)?.json as { exp: number } | undefined)?.exp ?? 0;
      expect(exp - t0).toBeGreaterThanOrEqual(ttl - 1);
      expect(exp - t0).toBeLessThanOrEqual(ttl + 1);
      const body = (await res.json()) as { expires_at: string };
      expect(Math.abs(Date.parse(body.expires_at) / 1000 - exp)).toBeLessThanOrEqual(1);
    }
  });

  it("checks access first: no access is the standard 404, audited, and nothing reaches DWS", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const { item } = await publishPdf(hub, owner);
    const before = fake.requests.length;
    for (const path of [item.id, "itm_does_not_exist"]) {
      const res = await openSession(hub, path, session(email("stranger")));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: { code: "not_found", message: "not found" } });
    }
    const unknownVersion = await openSession(hub, item.id, session(owner), "ver_nope");
    expect(unknownVersion.status).toBe(404);
    expect(fake.requests.length).toBe(before);
    const events = await audit(hub, owner, item.id);
    expect(events.filter((e) => e.action === "item.open").map((e) => [e.outcome, e.reason])).toEqual([
      ["denied", "no_access"],
    ]);
  });

  it("refuses an html item (400, nothing at DWS, nothing audited), agent tokens (403), and answers 503 without DWS", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const html = await publishHtml(hub, session(owner));
    const before = fake.requests.length;
    const res = await openSession(hub, html.item.id, session(owner));
    expect(res.status).toBe(400);
    expect(fake.requests.length).toBe(before);
    expect((await audit(hub, owner, html.item.id)).filter((e) => e.action === "item.open")).toEqual([]);

    const { item } = await publishPdf(hub, owner);
    const agent = await openSession(hub, item.id, devAgent(owner, ["read", "publish"]));
    expect(agent.status).toBe(403);
    expect(fake.requests.length).toBe(before);

    const plain = makeHub(t.db);
    const owner2 = email("owner2");
    const pdf2 = await publishPdf(plain, owner2);
    const none = await openSession(plain, pdf2.item.id, session(owner2));
    expect(none.status).toBe(503);
    expect(((await none.json()) as { error: { code: string } }).error.code).toBe("viewer_not_configured");
  });

  it("a cross-site request is refused before anything happens", async () => {
    const { hub } = hubWith(fake);
    const owner = email("owner");
    const { item } = await publishPdf(hub, owner);
    const before = fake.requests.length;
    const res = await openSession(hub, item.id, { "X-Dev-User": owner, Origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(fake.requests.length).toBe(before);
  });
});

describe("recheck after a failed load (finding 1)", () => {
  const lists = (f: FakeDws) => f.requests.filter((r) => r.operation === "list").length;

  it("a document deleted outside the hub is found by a recheck and uploaded again; a present one is not; a client cannot force an upload", async () => {
    const own = await startFakeDws();
    try {
      const { hub, logs: l } = hubWith(own);
      const owner = email("owner");
      const viewer = email("viewer");
      const { item } = await publishPdf(hub, owner);
      await share(hub, owner, item.id, [{ email: viewer, role: "viewer" }]);
      expect((await openSession(hub, item.id, session(owner))).status).toBe(200);
      // Present: the viewer's recheck lists, finds it, and uploads nothing.
      const present = await openSession(hub, item.id, session(viewer), "current", {
        recheck: true,
        purpose: "edit",
      });
      expect(present.status).toBe(200);
      expect(own.uploads, "a recheck with the document present uploads nothing").toBe(1);
      expect(lists(own)).toBe(1);
      expect(
        (own.sessions.at(-1)?.json as { allowed_documents?: { permissions: string[] }[] } | undefined)
          ?.allowed_documents?.[0]?.permissions,
      ).toEqual(["read"]);
      // Deleted outside the hub: DWS still issues sessions for it, so only the recheck notices.
      own.documents.clear();
      expect((await openSession(hub, item.id, session(owner))).status).toBe(200);
      expect(own.uploads, "without a recheck nothing notices").toBe(1);
      const repaired = await openSession(hub, item.id, session(owner), "current", { recheck: true });
      expect(repaired.status).toBe(200);
      expect(own.uploads, "the recheck found it gone and uploaded again").toBe(2);
      expect(own.documents.size).toBe(1);
      expect(l.lines.join("\n")).toContain("hub: viewer recheck: provider=dws");
      const opens = (await audit(hub, owner, item.id)).filter((e) => e.action === "item.open");
      expect(opens[0]?.detail).toMatchObject({ recheck: "missing", uploaded: true, permissions: ["read"] });
    } finally {
      await own.stop();
    }
  });

  it("one existence check per person per 30 seconds; a stranger's recheck is the standard 404 with no check", async () => {
    const own = await startFakeDws();
    try {
      const { hub, logs: l } = hubWith(own);
      const owner = email("owner");
      const { item } = await publishPdf(hub, owner);
      await openSession(hub, item.id, session(owner));
      for (let i = 0; i < 3; i++) {
        expect((await openSession(hub, item.id, session(owner), "current", { recheck: true })).status).toBe(
          200,
        );
      }
      expect(lists(own), "only the first recheck in 30 s lists").toBe(1);
      expect(l.lines.filter((x) => x.includes("hub: viewer recheck skipped"))).toHaveLength(2);
      const opens = (await audit(hub, owner, item.id)).filter((e) => e.action === "item.open");
      expect(opens[0]?.detail).toMatchObject({ recheckSkipped: "rate_limited" });
      const stranger = await openSession(hub, item.id, session(email("stranger")), "current", {
        recheck: true,
      });
      expect(stranger.status).toBe(404);
      expect(lists(own)).toBe(1);
    } finally {
      await own.stop();
    }
  });
});

describe("a recheck on an account with more documents than a listing page (finding 7)", () => {
  it("issues the session instead of answering 503", async () => {
    // 11 documents: more than DWS's default page of 10, and 3 pages of 4.
    const own = await startFakeDws({ maxDocuments: 20 });
    try {
      for (let i = 0; i < 10; i++) own.addExternalDocument();
      const { hub } = hubWith(own, {}, logs(), { listPageSize: 4 });
      const owner = email("owner");
      const { item } = await publishPdf(hub, owner);
      expect((await openSession(hub, item.id, session(owner))).status).toBe(200);
      const res = await openSession(hub, item.id, session(owner), "current", { recheck: true });
      expect(res.status, "a paged listing answers the recheck").toBe(200);
      expect(own.uploads).toBe(1);
      expect(own.requests.filter((r) => r.operation === "list")).toHaveLength(3);
      const opens = (await audit(hub, owner, item.id)).filter((e) => e.action === "item.open");
      expect(opens[0]?.detail).toMatchObject({ recheck: "present", uploaded: false });
    } finally {
      await own.stop();
    }
  });
});

describe("/api/config and the page policy", () => {
  it("pdf is ready only with the key and the provider wired; only then does the policy admit the engine and blob: images", async () => {
    const { hub } = hubWith(fake);
    const cfg = (await (await hub.app.request("/api/config", { headers: session(email("x")) })).json()) as {
      viewers: Record<string, unknown>;
    };
    expect(cfg.viewers.pdf).toEqual({ status: "ready", provider: "dws" });
    const page = await hub.app.request("/", { headers: session(email("x")) });
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain(`connect-src 'self' ${FAKE_ENGINE_ORIGIN};`);
    expect(csp).toContain("img-src 'self' data: blob:;");
    expect(csp).toContain("script-src 'self';");
    expect(csp).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline|worker-src/);

    // The key without a client (as every hub test before this one): not implemented, policy unchanged.
    const keyOnly = makeHub(t.db, { DWS_API_KEY: "a-key-value-without-client" });
    const cfg2 = (await (
      await keyOnly.app.request("/api/config", { headers: session(email("y")) })
    ).json()) as {
      viewers: Record<string, { status: string }>;
    };
    expect(cfg2.viewers.pdf?.status).toBe("not_implemented");
    const csp2 = (await keyOnly.app.request("/", { headers: session(email("y")) })).headers.get(
      "content-security-policy",
    );
    expect(csp2).toContain("connect-src 'self';");
    expect(csp2).toContain("img-src 'self' data:;");
  });

  it("when DWS_DOCUMENT_ENGINE_ORIGINS is omitted, CSP emits Nutrient wildcard origins and auto-discovery validates sessions fail-closed", async () => {
    const goodEngine = await startFakeDws({ serverUrl: "https://tenant-1.nutrient-powered.io" });
    const badEngine = await startFakeDws({ serverUrl: "https://de.elsewhere.example.test" });
    try {
      const { hub: goodHub } = hubWith(goodEngine, { DWS_DOCUMENT_ENGINE_ORIGINS: "" });
      const page = await goodHub.app.request("/", { headers: session(email("auto-ok")) });
      const csp = page.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("connect-src 'self' https://*.nutrient.io https://*.nutrient-powered.io;");

      const owner = email("auto-owner");
      const { item } = await publishPdf(goodHub, owner);
      const okRes = await openSession(goodHub, item.id, session(owner));
      expect(okRes.status).toBe(200);

      const { hub: badHub, logs: badLogs } = hubWith(badEngine, { DWS_DOCUMENT_ENGINE_ORIGINS: "" });
      const { item: badItem } = await publishPdf(badHub, owner);
      const badRes = await openSession(badHub, badItem.id, session(owner));
      expect(badRes.status).toBe(503);
      expect(badLogs.lines.join("\n")).toContain(
        "points at Document Engine https://de.elsewhere.example.test, which is not an allowed Nutrient HTTPS origin (*.nutrient.io, *.nutrient-powered.io)",
      );
    } finally {
      await goodEngine.stop();
      await badEngine.stop();
    }
  });
});

describe("data classes (follow-up finding 5)", () => {
  it("a customer-class PDF is 403 viewer_not_allowed with a denied item.open, and DWS sees no upload and no session; a confidential one opens", async () => {
    const own = await startFakeDws();
    try {
      const { hub } = hubWith(own);
      const owner = email("owner");
      const { item } = await publishPdf(hub, owner, "customer");
      // The API refuses to create customer items, so the row is changed directly.
      await t.handle.sql`UPDATE items SET data_class = 'customer' WHERE id = ${item.id}`;
      const res = await openSession(hub, item.id, session(owner));
      expect(own.uploads, "no upload").toBe(0);
      expect(own.sessions, "no session").toHaveLength(0);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: {
          code: "viewer_not_allowed",
          message: "This item's data class is not opened in the PDF viewer; download the original instead.",
        },
      });
      const opens = (await audit(hub, owner, item.id)).filter((e) => e.action === "item.open");
      expect(opens).toEqual([
        expect.objectContaining({
          outcome: "denied",
          reason: "viewer_data_class",
          detail: expect.objectContaining({ viewer: "dws", dataClass: "customer" }),
        }),
      ]);

      const conf = await hub.app.request(
        "/api/items",
        multipart(
          { kind: "pdf", title: "conf", data_class: "confidential", file: new Blob([PDF_BYTES]) },
          session(owner),
        ),
      );
      expect(conf.status).toBe(201);
      const confItem = ((await conf.json()) as { item: { id: string } }).item;
      expect((await openSession(hub, confItem.id, session(owner))).status).toBe(200);
      expect(own.uploads).toBe(1);
    } finally {
      await own.stop();
    }
  });
});

describe("DWS refusals", () => {
  it("a quota refusal answers 503 viewer_unavailable, writes no allowed item.open, and the next open works once DWS allows it", async () => {
    const own = await startFakeDws({ maxDocuments: 0 });
    try {
      const { hub, logs: l } = hubWith(own);
      const owner = email("owner");
      const { item } = await publishPdf(hub, owner);
      const res = await openSession(hub, item.id, session(owner));
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: {
          code: "viewer_unavailable",
          message: "the PDF viewer is temporarily unavailable; download the original instead",
        },
      });
      expect(
        l.lines.some((x) => /pdf viewer unavailable: DWS upload failed: HTTP 403 \(quota\)/.test(x)),
      ).toBe(true);
      expect(
        (await audit(hub, owner, item.id)).filter((e) => e.action === "item.open" && e.outcome === "allowed"),
      ).toEqual([]);
      own.maxDocuments = 10;
      expect((await openSession(hub, item.id, session(owner))).status).toBe(200);
    } finally {
      await own.stop();
    }
  });

  it("a cap full of copies opened within a session's lifetime answers 503 viewer_unavailable; nothing is uploaded or deleted at DWS", async () => {
    const own = await startFakeDws();
    // Rows of earlier tests in this file count toward the cap too: set them aside.
    await t.handle.sql`UPDATE viewer_documents SET provider = 'dws_other' WHERE provider = 'dws'`;
    try {
      const { hub, logs: l } = hubWith(own, { DWS_MAX_DOCUMENTS: "1" });
      const owner = email("owner");
      const open = await publishPdf(hub, owner, "on someone's screen");
      const next = await publishPdf(hub, owner, "next");
      expect((await openSession(hub, open.item.id, session(owner))).status).toBe(200);
      const res = await openSession(hub, next.item.id, session(owner));
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: {
          code: "viewer_unavailable",
          message: "the PDF viewer is temporarily unavailable; download the original instead",
        },
      });
      expect(own.uploads, "nothing uploaded for the refused open").toBe(1);
      expect(own.deletes, "the open copy is not deleted under its viewer").toBe(0);
      expect(own.documents.size).toBe(1);
      // DWS_SESSION_TTL_SECONDS (3600) plus the two-minute margin.
      expect(l.lines.join("\n")).toContain(
        "the document cap (1) at dws is full of copies opened in the last 62 minutes",
      );
      expect(
        (await audit(hub, owner, next.item.id)).filter(
          (e) => e.action === "item.open" && e.outcome === "allowed",
        ),
      ).toEqual([]);
    } finally {
      await t.handle.sql`UPDATE viewer_documents SET provider = 'dws' WHERE provider = 'dws_other'`;
      await own.stop();
    }
  });

  it("unknown DWS documents that fill DWS_MAX_DOCUMENTS make opens 503 with a log line saying why (finding 2)", async () => {
    const own = await startFakeDws();
    try {
      const { hub, client, logs: l } = hubWith(own, { DWS_MAX_DOCUMENTS: "2" });
      own.addExternalDocument();
      own.addExternalDocument();
      await reconcileViewerDocuments({ db: t.db, blobs: hub.blobs }, client, { log: (x) => l.lines.push(x) });
      const owner = email("owner");
      const { item } = await publishPdf(hub, owner);
      const res = await openSession(hub, item.id, session(owner));
      expect(res.status).toBe(503);
      expect(l.lines.join("\n")).toMatch(
        /2 documents stored at dws are unknown to the hub and fill the document cap \(2\)/,
      );
      expect(own.uploads).toBe(0);
    } finally {
      await own.stop();
    }
  });

  it("a session pointing at an engine the policy does not admit is refused with a log line naming it", async () => {
    const own = await startFakeDws({ serverUrl: "https://de.elsewhere.example.test" });
    try {
      const { hub, logs: l } = hubWith(own);
      const owner = email("owner");
      const { item } = await publishPdf(hub, owner);
      const res = await openSession(hub, item.id, session(owner));
      expect(res.status).toBe(503);
      expect(l.lines.join("\n")).toContain(
        "points at Document Engine https://de.elsewhere.example.test, which DWS_DOCUMENT_ENGINE_ORIGINS does not list",
      );
    } finally {
      await own.stop();
    }
  });
});

describe("permanent failures are not retried into new sessions or uploads (findings 2 and 4)", () => {
  const errorOf = async (res: Response) =>
    ((await res.json()) as { error: { code: string; message: string } }).error;
  const misconfigured = {
    code: "viewer_misconfigured",
    message: "The PDF viewer is not set up correctly on this hub. Download the original instead.",
  };

  it("an engine the policy does not admit spends one session per process, however many opens follow, and answers viewer_misconfigured", async () => {
    const own = await startFakeDws({ serverUrl: "https://de.elsewhere.example.test" });
    try {
      const { hub, logs: l } = hubWith(own);
      const owner = email("owner");
      const viewer = email("viewer");
      const { item } = await publishPdf(hub, owner);
      await share(hub, owner, item.id, [{ email: viewer, role: "viewer" }]);
      for (const who of [owner, viewer, owner, viewer, owner]) {
        const res = await openSession(hub, item.id, session(who));
        expect(res.status, who).toBe(503);
        expect(await errorOf(res)).toEqual(misconfigured);
      }
      expect(own.sessions, "one session issued in this process").toHaveLength(1);
      // Access is still checked first: a stranger gets the standard 404, and DWS hears nothing.
      const before = own.requests.length;
      expect((await openSession(hub, item.id, session(email("stranger")))).status).toBe(404);
      expect(own.requests.length).toBe(before);
      const opened = l.lines.filter((x) => x.includes("hub: pdf viewer configuration error: DWS session"));
      expect(opened, "the breaker opening is logged once").toHaveLength(1);
      expect(opened[0]).toContain(
        "points at Document Engine https://de.elsewhere.example.test, which DWS_DOCUMENT_ENGINE_ORIGINS does not list; opens are refused without calling DWS until the hub restarts",
      );
      expect(l.lines.filter((x) => x.includes("opens refused without calling DWS so far"))).toEqual([
        expect.stringContaining(
          "hub: pdf viewer configuration error: 1 opens refused without calling DWS so far",
        ),
      ]);
      expect(l.lines.join("\n")).not.toContain("pdf viewer unavailable");
      expect(
        (await audit(hub, owner, item.id)).filter((e) => e.action === "item.open" && e.outcome === "allowed"),
      ).toEqual([]);
    } finally {
      await own.stop();
    }
  });

  it("a refused key (401, 403) opens the breaker: no DWS call within the cool-down, DWS is asked again after it", async () => {
    const own = await startFakeDws();
    try {
      let clock = Date.now();
      const { hub, logs: l } = hubWith(own, {}, logs(), {}, () => clock);
      const owner = email("owner");
      const { item } = await publishPdf(hub, owner);
      expect((await openSession(hub, item.id, session(owner))).status).toBe(200);
      for (const status of [401, 403]) {
        own.failNext("session", { status, body: { error: "unauthorized" } });
        const res = await openSession(hub, item.id, session(owner));
        expect(res.status, String(status)).toBe(503);
        expect(await errorOf(res)).toEqual(misconfigured);
        expect(l.lines.at(-1)).toMatch(
          new RegExp(
            `^hub: pdf viewer authorisation error: DWS session failed: HTTP ${status} \\(auth\\): unauthorized; opens are refused without calling DWS for 300 s$`,
          ),
        );
        const before = own.requests.length;
        for (let i = 0; i < 3; i++) {
          clock += 60_000;
          const refused = await openSession(hub, item.id, session(owner));
          expect(refused.status).toBe(503);
          expect(await errorOf(refused)).toEqual(misconfigured);
        }
        expect(own.requests.length, "no DWS call within the cool-down").toBe(before);
        clock += AUTH_BREAKER_COOLDOWN_MS - 3 * 60_000;
        const after = await openSession(hub, item.id, session(owner));
        expect(after.status, "after the cool-down DWS is asked again").toBe(200);
        expect(own.requests.length).toBe(before + 1);
        expect(l.lines.join("\n")).toContain(
          "hub: pdf viewer breaker closed: the authorisation error cool-down ended after 3 refused opens; asking DWS again",
        );
      }
    } finally {
      await own.stop();
    }
  });

  it("an upload refused for its bytes (415) answers viewer_cannot_open and is not uploaded again on the next open; other items still open", async () => {
    const own = await startFakeDws();
    try {
      const { hub, logs: l } = hubWith(own);
      const owner = email("owner");
      const { item } = await publishPdf(hub, owner);
      own.failNext("upload", { status: 415, body: { error: "unsupported_media_type" } });
      for (let i = 0; i < 3; i++) {
        const res = await openSession(hub, item.id, session(owner));
        expect(res.status).toBe(422);
        expect(await errorOf(res)).toEqual({
          code: "viewer_cannot_open",
          message: "The PDF viewer could not open this file. Download the original instead.",
        });
      }
      expect(own.uploads, "one upload for three opens").toBe(1);
      expect(own.sessions).toHaveLength(0);
      expect(l.lines.join("\n")).toContain(
        "hub: pdf viewer cannot open the file: DWS upload failed: HTTP 415 (rejected): unsupported_media_type",
      );
      const other = await publishPdf(hub, owner, "other");
      expect((await openSession(hub, other.item.id, session(owner))).status).toBe(200);
    } finally {
      await own.stop();
    }
  });

  it("an outage (503 on upload) stays viewer_unavailable, its log line names the kind, and the next open uploads again", async () => {
    const own = await startFakeDws();
    try {
      const { hub, logs: l } = hubWith(own);
      const owner = email("owner");
      const { item } = await publishPdf(hub, owner);
      own.failNext("upload", { status: 503 });
      const res = await openSession(hub, item.id, session(owner));
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe("viewer_unavailable");
      expect(l.lines.join("\n")).toMatch(
        /hub: pdf viewer unavailable: DWS upload failed: HTTP 503 \(unavailable\).*\[kind=unavailable\]/,
      );
      expect((await openSession(hub, item.id, session(owner))).status).toBe(200);
      expect(own.uploads).toBe(2);
    } finally {
      await own.stop();
    }
  });
});

describe("deleting the item", () => {
  it("deletes its DWS documents after commit; a failure stays queued and the purge run retries it", async () => {
    const own = await startFakeDws();
    try {
      const { hub, client } = hubWith(own);
      const owner = email("owner");
      const a = await publishPdf(hub, owner, "a");
      const b = await publishPdf(hub, owner, "b");
      for (const id of [a.item.id, b.item.id])
        expect((await openSession(hub, id, session(owner))).status).toBe(200);
      expect(own.documents.size).toBe(2);
      expect(
        (await hub.app.request(`/api/items/${a.item.id}`, { method: "DELETE", headers: session(owner) }))
          .status,
      ).toBe(200);
      expect(own.documents.size).toBe(1);
      own.failNext("delete", { status: 502 });
      expect(
        (await hub.app.request(`/api/items/${b.item.id}`, { method: "DELETE", headers: session(owner) }))
          .status,
      ).toBe(200);
      expect(own.documents.size).toBe(1);
      // What server.ts's scheduled run does after purgePendingBlobs.
      const run = await purgeViewerDocuments({ db: t.db, blobs: hub.blobs }, client);
      expect(run.deleted).toBe(1);
      expect(own.documents.size).toBe(0);
    } finally {
      await own.stop();
    }
  });
});

describe("secrets", () => {
  it("the key and every session token stay out of logs, errors, audit detail, /api/config and the config object", async () => {
    const own = await startFakeDws();
    own.echoSecrets = true; // every DWS error body repeats the caller's key and the last token
    try {
      let clock = Date.now();
      const { hub, logs: l } = hubWith(own, {}, logs(), {}, () => clock);
      expect(JSON.stringify(hub.config)).not.toContain(own.apiKey);
      const owner = email("owner");
      const { item } = await publishPdf(hub, owner);
      const delivered: string[] = [];
      const ok = await openSession(hub, item.id, session(owner));
      delivered.push(((await ok.json()) as { session: { token: string } }).session.token);
      const bodies: string[] = [];
      // Every failing call after a token was issued, so the fake has a token to echo.
      for (const [op, status] of [
        ["session", 500],
        ["session", 401],
        ["session", 429],
        ["session", 400],
      ] as const) {
        own.failNext(op, { status });
        const res = await openSession(hub, item.id, session(owner));
        expect(res.status).toBe(503);
        bodies.push(await res.text());
        clock += AUTH_BREAKER_COOLDOWN_MS; // past the breaker a refused key opens
      }
      // A refused key, through an upload.
      const second = await publishPdf(hub, owner, "second");
      own.failNext("upload", { status: 401 });
      bodies.push(await (await openSession(hub, second.item.id, session(owner))).text());
      // While the breaker is open: refused without DWS, and its count line carries the
      // redacted reason too.
      const whileOpen = await openSession(hub, item.id, session(owner));
      expect(whileOpen.status).toBe(503);
      bodies.push(await whileOpen.text());
      expect(bodies.at(-1)).toContain("viewer_misconfigured");
      clock += AUTH_BREAKER_COOLDOWN_MS;
      own.failNext("delete", { status: 500 });
      await hub.app.request(`/api/items/${second.item.id}`, { method: "DELETE", headers: session(owner) });
      const ok2 = await openSession(hub, item.id, session(owner));
      delivered.push(((await ok2.json()) as { session: { token: string } }).session.token);

      bodies.push(await (await hub.app.request("/api/config", { headers: session(owner) })).text());
      bodies.push(JSON.stringify(await audit(hub, owner, item.id)));
      const rows = await t.handle.sql`SELECT last_error FROM viewer_documents WHERE last_error IS NOT NULL`;
      bodies.push(JSON.stringify(rows));

      // The mechanism had something to hide: the fake echoed the key and tokens in its errors.
      expect(own.issuedTokens.length).toBeGreaterThanOrEqual(2);
      const everything = [...l.lines, ...bodies].join("\n");
      expect(everything).not.toContain(own.apiKey);
      for (const tok of own.issuedTokens) {
        expect(everything).not.toContain(tok);
        for (const part of tok.split(".")) if (part.length >= 12) expect(everything).not.toContain(part);
      }
      expect(everything).not.toMatch(/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\./);
      // ...and the redaction is what kept them out (the fake did send them).
      expect(l.lines.some((x) => x.includes("[redacted]"))).toBe(true);
      expect(delivered).toHaveLength(2);
    } finally {
      await own.stop();
    }
  });
});
