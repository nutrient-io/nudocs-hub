import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  devAgent,
  email,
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
const mine = "/api/template-submissions";
const inbox = "/api/org/template-submissions";
const checks = ["identity", "rights", "source", "instructions", "accessibility", "isolated-preview"];
const sample = (name: string) =>
  readFileSync(new URL(`../../../examples/community/decision-check/${name}`, import.meta.url));
const files = {
  "listing.json": sample("listing.json").toString(),
  "manifest.json": sample("manifest.json").toString(),
  "preview.png": sample("preview.png").toString("base64"),
  "template.html": sample("template.html").toString(),
};

async function person(hub: Hub, address: string) {
  const headers = session(address);
  const get = (path: string) => hub.app.request(path, { headers });
  const post = async (path: string, body: unknown) => hub.app.request(path, json("POST", body, headers));
  const { user } = (await (await get("/api/me")).json()) as { user: { id: string } };
  return {
    headers,
    get,
    post,
    id: user.id,
    submit: (changes: Record<string, unknown> = {}) =>
      post(mine, { as_user: user.id, reviewed: true, rights: true, files, ...changes }),
  };
}

type Summary = { id: string; slug: string; version: string; status: string; digest: string };
async function result(response: Response): Promise<Summary> {
  expect(response.status).toBe(201);
  return ((await response.json()) as { submission: Summary }).submission;
}

describe("local template submission queue", () => {
  it("refuses truncated, oversized and metadata-bearing PNG previews", async () => {
    const hub = makeHub(t.db, { ADMIN_EMAILS: email("operator") });
    const author = await person(hub, email("author"));
    const png = sample("preview.png");
    const oversized = Buffer.from(png);
    oversized.writeUInt32BE(4097, 16);
    const metadata = ["eXIf", "tEXt", "zTXt", "iTXt"].map((type) =>
      Buffer.concat([
        png.subarray(0, 33),
        Buffer.alloc(4),
        Buffer.from(type),
        Buffer.alloc(4),
        png.subarray(33),
      ]),
    );
    for (const bytes of [png.subarray(0, 16), png.subarray(0, -1), oversized, ...metadata]) {
      const response = await author.submit({ files: { ...files, "preview.png": bytes.toString("base64") } });
      expect.soft(response.status).toBe(400);
    }
    expect(await (await author.get(mine)).json()).toEqual({ submissions: [] });
  });

  it("keeps unrecognized keys, request bytes and failed insert parameters out of error output", async () => {
    const marker = "fictional-private-canary";
    const messages: string[] = [];
    const hub = makeHub(
      t.db,
      { ADMIN_EMAILS: email("operator") },
      {
        log: { warn: (line) => messages.push(line), error: (line) => messages.push(line) },
      },
    );
    const author = await person(hub, email("author"));
    const malformed = await author.submit({ files: { ...files, [marker]: "unexpected" } });
    expect(malformed.status).toBe(400);
    expect.soft((await malformed.text()).includes(marker)).toBe(false);
    await t.handle
      .sql`ALTER TABLE template_submissions ADD CONSTRAINT test_force_failure CHECK (slug <> 'failed-insert')`;
    const failed = await author.submit({
      files: {
        ...files,
        "manifest.json": files["manifest.json"].replaceAll("decision-check", "failed-insert"),
        "listing.json": files["listing.json"].replace("Example Studio", marker),
      },
    });
    expect(failed.status).toBe(500);
    expect((await failed.text()).includes(marker)).toBe(false);
    expect(messages.some((line) => line.includes(marker))).toBe(false);
  });

  it("persists separate approval and publication receipts without exposing either to the author", async () => {
    const a = email("reviewer");
    const b = email("publisher");
    const hub = makeHub(t.db, { ADMIN_EMAILS: `${a},${b}` });
    const reviewer = await person(hub, a);
    const publisher = await person(hub, b);
    const author = await person(hub, email("author"));
    const row = await result(await author.submit());
    const url = `${inbox}/${row.id}/decision`;
    const target = { slug: row.slug, version: row.version, digest: row.digest };
    const review = {
      ...target,
      as_user: reviewer.id,
      status: "approved",
      reviewer: "reviewer-1",
      reason: "review note",
      checks,
    };
    const publication = {
      ...target,
      as_user: publisher.id,
      status: "published",
      reviewer: "publisher-2",
      reason: "publication note",
    };
    expect((await reviewer.post(url, review)).status).toBe(200);
    expect((await publisher.post(url, publication)).status).toBe(200);
    expect((await publisher.post(url, publication)).status).toBe(409);
    const [stored] = await t.handle.sql`SELECT * FROM template_submissions WHERE id = ${row.id}`;
    expect(stored?.reviewer_id).toBe(reviewer.id);
    expect(stored?.reviewer_ref).toBe(review.reviewer);
    expect(Date.parse(String(stored?.reviewed_at))).toBeGreaterThan(0);
    expect(stored?.reason).toBe(review.reason);
    expect(stored?.review_checks).toEqual(checks);
    expect(stored?.publisher_id).toBe(publisher.id);
    expect(stored?.publisher_ref).toBe(publication.reviewer);
    expect(Date.parse(String(stored?.published_at))).toBeGreaterThanOrEqual(
      Date.parse(String(stored?.reviewed_at)),
    );
    expect(stored?.publication_reason).toBe(publication.reason);
    const history = await (await author.get(mine)).text();
    const audit = await t.handle
      .sql`SELECT detail FROM audit_events WHERE detail->>'submissionId' = ${row.id}`;
    for (const value of [review.reason, review.reviewer, publication.reason, publication.reviewer]) {
      expect(history).not.toContain(value);
      expect(JSON.stringify(audit)).not.toContain(value);
    }
  });

  it("requires a separate named reviewer, never a wildcard or an excluded domain", async () => {
    const name = email("author");
    for (const setting of [undefined, "*", name, "review@example.test"]) {
      const hub = makeHub(t.db, { ADMIN_EMAILS: setting });
      const author = await person(hub, name);
      expect(await (await author.get("/api/config")).json()).toMatchObject({ template_drafts: true });
      expect(await (await author.get("/api/org/features")).json()).toMatchObject({
        can_review_templates: setting === name,
        template_review_enabled: false,
      });
      expect((await author.submit()).status).toBe(403);
      if (setting !== name) expect((await author.get(inbox)).status).toBe(403);
    }
  });

  it("only a human owner can read or cite the selected HTML version, even if the item is shared", async () => {
    const admin = email("reviewer");
    const hub = makeHub(t.db, { ADMIN_EMAILS: admin });
    const addr = email("creator");
    const author = await person(hub, addr);
    const reviewer = await person(hub, admin);
    const html = "<h1>Private marker</h1><!-- do not send -->";
    const { item, version } = await publishHtml(hub, author.headers, "Private source", html);
    const source = { item_id: item.id, version_id: version.id };
    const path = `/api/items/${item.id}/versions/${version.id}/template-source`;
    expect((await reviewer.get(path)).status).toBe(404);
    const grant = await hub.app.request(
      `/api/items/${item.id}/grants`,
      json(
        "PUT",
        {
          principal: { type: "user", email: admin },
          role: "editor",
        },
        author.headers,
      ),
    );
    expect(grant.status).toBe(200);
    expect((await reviewer.get(path)).status).toBe(403);
    expect((await author.get(`${path}?as_user=${reviewer.id}`)).status).toBe(409);
    const response = await author.get(path);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ html });
    expect(
      (await hub.app.request(path.replace("/api/", "/api/cli/"), { headers: devAgent(addr) })).status,
    ).toBe(403);
    expect((await reviewer.get(mine)).status).toBe(200);
    const other = await person(hub, email("second"));
    expect((await other.submit({ source })).status).toBe(404);
    expect((await author.submit({ source: { ...source, version_id: author.id } })).status).toBe(404);
    const pdf = await hub.app.request(
      "/api/items",
      multipart(
        { kind: "pdf", title: "Paper", file: new Blob([PDF_BYTES as Uint8Array<ArrayBuffer>]) },
        author.headers,
      ),
    );
    const paper = (await pdf.json()) as { item: { id: string }; version: { id: string } };
    expect(
      (await author.get(`/api/items/${paper.item.id}/versions/${paper.version.id}/template-source`)).status,
    ).toBe(400);
    expect(
      (await author.submit({ source: { item_id: paper.item.id, version_id: paper.version.id } })).status,
    ).toBe(400);
    const before = await (await author.get(`/api/items/${item.id}/grants`)).json();
    const row = await result(await author.submit({ source }));
    const [stored] = await t.handle.sql`SELECT * FROM template_submissions WHERE id = ${row.id}`;
    expect(JSON.stringify(stored)).not.toContain("Private marker");
    expect(JSON.stringify(stored)).not.toContain(item.id);
    expect(JSON.stringify(stored)).not.toContain(version.id);
    expect(await (await author.get(`/api/items/${item.id}/grants`)).json()).toEqual(before);
    expect(await (await author.get(path)).json()).toEqual({ html });
  });

  it("queues one exact package on retries, permits no agent, account or tenant crossover", async () => {
    const admin = email("operator");
    const hub = makeHub(t.db, { ADMIN_EMAILS: admin });
    const owner = email("owner");
    const author = await person(hub, owner);
    const reviewer = await person(hub, admin);
    const outsider = await person(hub, email("reader"));
    for (const change of [
      { reviewed: false },
      { rights: false },
      { as_user: undefined },
      { extra: "source" },
      { files: { ...files, "original.html": "private" } },
      { files: { ...files, "template.html": "changed" } },
      { files: { ...files, "preview.png": "not a screenshot" } },
    ])
      expect((await author.submit(change)).status).toBe(400);
    expect((await author.submit({ as_user: reviewer.id })).status).toBe(409);
    expect((await hub.app.request(mine, json("POST", {}, { "X-Dev-User": owner }))).status).toBe(403);
    expect(await (await author.get(mine)).json()).toEqual({ submissions: [] });
    const [first, retry] = await Promise.all([author.submit().then(result), author.submit().then(result)]);
    expect(first).toEqual(retry);
    expect(first).toMatchObject({
      status: "pending",
      slug: "decision-check",
      previous_id: null,
      reason: null,
      digest: "6aeb3d9a9cc34131711eb7326c425c2ce5d4109f65186c92f752b0ee3a00f841",
    });
    expect((await author.get(`${mine}?as_user=${outsider.id}`)).status).toBe(409);
    expect(await (await author.get(mine)).json()).toEqual({ submissions: [first] });
    expect(await (await reviewer.get(inbox)).json()).toEqual({ submissions: [first] });
    expect(await (await reviewer.get(mine)).json()).toEqual({ submissions: [] });
    expect((await outsider.get(`${mine}/${first.id}`)).status).toBe(404);
    expect((await outsider.get(inbox)).status).toBe(403);
    expect((await author.get(inbox)).status).toBe(403);
    for (const path of [mine, inbox, `${inbox}/${first.id}`]) {
      expect(
        (await hub.app.request(path.replace("/api/", "/api/cli/"), { headers: devAgent(admin) })).status,
      ).toBe(403);
    }
    const replica = makeHub(t.db, { ORG_NAME: hub.config.orgName, ADMIN_EMAILS: admin });
    const reloaded = await person(replica, owner);
    for (const view of [
      await reviewer.get(`${inbox}/${first.id}`),
      await reloaded.get(`${mine}/${first.id}`),
    ]) {
      expect(view.headers.get("cache-control")).toContain("no-store");
      expect(await view.json()).toEqual({ submission: first, files });
    }
    const otherOrg = makeHub(t.db, { ADMIN_EMAILS: admin });
    const otherAdmin = await person(otherOrg, admin);
    const otherAuthor = await person(otherOrg, owner);
    expect((await otherAdmin.get(`${inbox}/${first.id}`)).status).toBe(404);
    expect(await (await otherAdmin.get(inbox)).json()).toEqual({ submissions: [] });
    expect((await otherAuthor.get(`${mine}/${first.id}`)).status).toBe(404);
    expect((await otherAuthor.submit({ previous_id: first.id })).status).toBe(404);
    await expect(
      t.handle.sql`UPDATE template_submissions SET digest='changed' WHERE id=${first.id}`,
    ).rejects.toThrow(/immutable/);
  });

  it("bounds concurrent pending reviews per author while allowing retries at the limit", async () => {
    const hub = makeHub(t.db, { ADMIN_EMAILS: email("review") });
    const author = await person(hub, email("creator"));
    const candidate = (n: number) => ({
      files: {
        ...files,
        "manifest.json": files["manifest.json"].replaceAll("decision-check", `decision-${n}`),
      },
    });
    const responses = await Promise.all(Array.from({ length: 11 }, (_, n) => author.submit(candidate(n))));
    const accepted = responses.filter((r) => r.status === 201);
    expect(accepted).toHaveLength(10);
    expect(responses.filter((r) => r.status === 409)).toHaveLength(1);
    const n = responses.findIndex((r) => r.status === 201);
    expect(await result(await author.submit(candidate(n)))).toEqual(await result(responses[n] as Response));
    expect((await (await person(hub, email("second"))).submit()).status).toBe(201);
  });

  it("does not accept an unlinked replacement at an already reviewed version", async () => {
    const admin = email("operator");
    const hub = makeHub(t.db, { ADMIN_EMAILS: admin });
    const author = await person(hub, email("creator"));
    const reviewer = await person(hub, admin);
    const row = await result(await author.submit());
    const receipt = {
      as_user: reviewer.id,
      status: "approved",
      reason: "All checks complete.",
      reviewer: "reviewer-2",
      slug: row.slug,
      version: row.version,
      digest: row.digest,
      checks,
    };
    const url = `${inbox}/${row.id}/decision`;
    const otherHub = makeHub(t.db, { ADMIN_EMAILS: admin });
    const otherReviewer = await person(otherHub, admin);
    expect((await otherReviewer.post(url, { ...receipt, as_user: otherReviewer.id })).status).toBe(404);
    expect((await reviewer.post(url, receipt)).status).toBe(200);
    const modified = { ...files, "listing.json": `${files["listing.json"]}\n` };
    expect((await author.submit({ files: modified })).status).toBe(409);
    const revised = { ...modified, "manifest.json": files["manifest.json"].replace("1.0.0", "1.0.1") };
    expect((await author.submit({ files: revised })).status).toBe(201);
  });

  it("binds each decision to the reviewed bytes, permits corrections and records publication separately", async () => {
    const owner = email("creator");
    const admin = email("review");
    const hub = makeHub(t.db, { ADMIN_EMAILS: `${owner},${admin}` });
    const author = await person(hub, owner);
    const reviewer = await person(hub, admin);
    const first = await result(await author.submit());
    const decide = (item: Summary, status: string, changes: Record<string, unknown> = {}, actor = reviewer) =>
      actor.post(`${inbox}/${item.id}/decision`, {
        as_user: actor.id,
        status,
        reason: "Fictional review note",
        reviewer: "reviewer-1",
        slug: item.slug,
        version: item.version,
        digest: item.digest,
        checks,
        ...changes,
      });
    expect(await (await author.get(inbox)).json()).toEqual({ submissions: [] });
    expect((await decide(first, "approved", {}, author)).status).toBe(403);
    expect((await decide(first, "approved", { checks: [] })).status).toBe(400);
    expect((await decide(first, "rejected", { reason: "  " })).status).toBe(400);
    expect((await decide(first, "published")).status).toBe(409);
    expect((await decide(first, "approved", { digest: "0".repeat(64) })).status).toBe(409);
    const replacement = (revision: number) => ({
      ...files,
      "listing.json": files["listing.json"] + " ".repeat(revision),
    });
    expect((await author.submit({ previous_id: first.id, files: replacement(1) })).status).toBe(409);
    expect(await (await decide(first, "changes-requested")).json()).toMatchObject({
      submission: { status: "changes-requested", reason: "Fictional review note" },
    });
    expect((await decide(first, "approved")).status).toBe(409);
    expect((await author.submit({ previous_id: first.id })).status).toBe(409);
    const second = await result(await author.submit({ previous_id: first.id, files: replacement(1) }));
    expect(second).toMatchObject({ previous_id: first.id, status: "pending" });
    expect((await decide(second, "rejected")).status).toBe(200);
    expect((await author.submit({ previous_id: first.id, files: replacement(2) })).status).toBe(409);
    const third = await result(await author.submit({ previous_id: second.id, files: replacement(2) }));
    const decisions = await Promise.all([decide(third, "approved"), decide(third, "approved")]);
    expect(decisions.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await (await author.get(`${mine}/${third.id}`)).json()).toMatchObject({
      submission: { status: "approved", reason: null },
    });
    expect(await (await decide(third, "published")).json()).toMatchObject({
      submission: { status: "published", reason: null },
    });
    expect((await decide(third, "published")).status).toBe(409);
    const audit = await t.handle.sql`SELECT detail FROM audit_events WHERE action LIKE 'template.%'`;
    expect(JSON.stringify(audit)).not.toContain("Fictional review note");
    expect(JSON.stringify(audit)).not.toContain("template.html");
  });
});
