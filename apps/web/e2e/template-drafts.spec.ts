import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test as browserTest, type Page } from "@playwright/test";
import { OIDC_HUB_PORT } from "./env";
import { agentPublishHtml, devSignIn, expect, sessionToken, shareWith, test, uniqueEmail } from "./fixtures";
import { startHubProcess } from "./hubProcess";

async function fits(page: Page) {
  const dialog = page.getByTestId("template-dialog");
  await expect(dialog).toBeVisible();
  expect(
    await dialog.evaluate(
      (node) =>
        node.scrollWidth <= node.clientWidth + 1 && node.getBoundingClientRect().right <= innerWidth + 1,
    ),
  ).toBe(true);
}

test("only the owner can start a template and cancellation leaves the selected version and grants alone", async ({
  page,
  request,
  person,
}) => {
  await devSignIn(page, uniqueEmail("template-owner"));
  const { item, version } = await agentPublishHtml(request, await sessionToken(page), {
    title: "Confidential title",
    html: "<table><tr><td>Private cost</td></tr></table>",
  });
  const other = await person("template-editor");
  await shareWith(page, item.id, [{ email: other.email, role: "editor" }]);
  const endpoint = `/api/items/${item.id}`;
  const read = async (path: string) => (await page.request.get(endpoint + path)).json();
  const grants = await read("/grants");
  const versions = await read("/versions");
  await other.page.goto(`/i/${item.id}`);
  await other.page.getByTestId("title-menu-trigger").click();
  await expect(other.page.getByText("Publish as template")).toHaveCount(0);
  expect((await other.page.request.get(`${endpoint}/versions/${version.id}/template-source`)).ok()).toBe(
    false,
  );
  await page.goto(`/i/${item.id}`);
  await page.getByTestId("title-menu-trigger").click();
  await page.getByRole("button", { name: "Publish as template" }).click();
  await expect(page.getByLabel("Template title")).toHaveValue("Field kit costs");
  await expect(page.getByTestId("template-dialog")).not.toContainText("Private cost");
  await page.getByRole("button", { name: "Keep my design" }).click();
  await expect(page.frameLocator('iframe[title="Source layout"]').getByText("Private cost")).toBeVisible();
  await expect(page.frameLocator('iframe[title="Proposed template"]').getByText("Private cost")).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByTestId("template-dialog")).toHaveCount(0);
  expect(await read("/versions")).toEqual(versions);
  expect(await read("/grants")).toEqual(grants);
  expect((await read("")).item.current_version_id).toBe(version.id);
  expect((await (await page.request.get("/api/template-submissions")).json()).submissions).toEqual([]);
});

const input = `<!doctype html><title>PRIVATE_TITLE</title><!-- PRIVATE_COMMENT -->
  <meta name="description" content="PRIVATE_META"><script type="application/json">{"id":"PRIVATE_DATA"}</script>
  <a href="https://private.invalid/PRIVATE_LINK">PRIVATE_TEXT</a><img src="https://private.invalid/PRIVATE_IMAGE">
  <table><tr><td>PRIVATE_AMOUNT</td></tr><tr><td>PRIVATE_TOTAL</td></tr></table>`;
const files = ["manifest.json", "listing.json", "template.html", "preview.png"] as const;

async function evidence(page: Page, name: string) {
  const out = process.env.TEMPLATE_TEST_OUTPUT;
  if (!out) return;
  const target = page.getByTestId("template-dialog");
  await target.evaluate((el) => {
    el.scrollTop = 0;
  });
  await page.screenshot({ path: join(out, `${name}.png`) });
}

function reviewActions(origin: string, admin: Page, unexpected: string[], slug: string) {
  const open = async (p: Page, email: string) => {
    const response = await p.request.post(`${origin}/api/dev/session`, {
      headers: { Origin: origin, "X-Hub-Request": "1" },
      data: { email },
    });
    expect(response.status()).toBe(200);
    await p.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin || ["blob:", "data:"].includes(url.protocol)) return route.continue();
      unexpected.push(url.origin);
      return route.abort();
    });
    await p.goto(origin);
  };
  const click = (p: Page, name: string) => p.getByRole("button", { name, exact: true }).click();
  const previous = async (p: Page, label: string, review = false) => {
    await p.reload();
    await click(p, "Templates");
    if (review) await click(p, "Review inbox");
    await p
      .getByRole("button", { name: new RegExp(`${slug}.*${label}`) })
      .first()
      .click();
  };
  const decide = async (status: string, reason: string, stage = "Pending review") => {
    await previous(admin, stage, true);
    await admin.getByText("Package digest", { exact: true }).click();
    const digest = await admin.getByTestId("template-dialog").locator("code").textContent();
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    const checks =
      status === "approved"
        ? ["identity", "rights", "source", "instructions", "accessibility", "isolated-preview"]
        : [];
    await admin.getByLabel("Decision record (JSON)").fill(
      JSON.stringify({
        slug,
        version: "1.0.0",
        status,
        reason,
        digest,
        reviewer: "fixture-reviewer",
        checks,
      }),
    );
    const response = admin.waitForResponse((r) => r.url().endsWith("/decision"), { timeout: 5000 });
    await click(admin, "Record decision");
    expect((await response).status()).toBe(200);
    await expect(
      admin.getByText(
        status === "approved"
          ? "Approved for handoff"
          : status === "published"
            ? "Published"
            : "Changes requested",
        { exact: true },
      ),
    ).toBeVisible();
  };

  return { open, click, previous, decide };
}

// The normal suite has no named reviewers. This Hub exists only for this test.
browserTest(
  "a local file becomes an independent four-file review with a separate publication record",
  async ({ page, browser, browserName }) => {
    const origin = `http://hub.localhost:${OIDC_HUB_PORT}`;
    const reviewer = "reviewer@example.com";
    const hub = await startHubProcess({
      port: OIDC_HUB_PORT,
      env: { ADMIN_EMAILS: reviewer, ALLOWED_EMAIL_DOMAINS: "example.com" },
    });
    const admin = await browser.newPage();
    const unexpected: string[] = [];
    const { open, click, previous, decide } = reviewActions(origin, admin, unexpected, "field-kit-costs");
    const submit = async () => {
      const button = page.getByRole("button", { name: "Submit for review" });
      await expect(button).toBeDisabled();
      await page.getByLabel(/I inspected/).check();
      await expect(button).toBeDisabled();
      await page.getByLabel(/I can distribute/).check();
      await button.click();
      await expect(page.getByText("Pending review", { exact: true })).toBeVisible();
    };
    try {
      await open(page, "author@example.com");
      await open(admin, reviewer);
      const sent: string[] = [];
      page.on("request", (r) => {
        if (r.postData()) sent.push(r.postData() ?? "");
      });
      await page.route("**/api/org/features", (route) => route.abort(), { times: 1 });
      await click(page, "Templates");
      await page
        .getByLabel("Choose HTML file")
        .setInputFiles({ name: "PRIVATE_NAME.html", mimeType: "text/html", buffer: Buffer.from(input) });
      await page.getByLabel("Creator ID").fill("field-notes");
      await page.getByLabel("Public credit").fill("Field Notes");
      await page.getByLabel("Input 1 value").fill("138");
      await fits(page);
      await evidence(page, `edit-${browserName}`);
      await click(page, "Review four files");
      await expect(page.getByRole("img", { name: /Starting values/ })).toBeVisible();
      await expect(page.getByText(/No independent reviewer/)).toHaveCount(0);
      await click(page, "Retry reviewer check");
      await expect(page.getByRole("button", { name: "Submit for review" })).toBeDisabled();
      await evidence(page, `review-${browserName}`);
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await fits(page);
        await evidence(page, `review-${width}-${browserName}`);
      }
      const proposed: Record<string, string> = {};
      for (const name of files) {
        await click(page, name);
        if (name === "preview.png") {
          const url = await page.getByRole("img", { name: /Starting values/ }).getAttribute("src");
          proposed[name] = url?.split(",")[1] ?? "";
        } else proposed[name] = await page.getByLabel(`${name} content`).inputValue();
        expect(proposed[name]).not.toContain("PRIVATE_");
      }
      expect(sent).toHaveLength(0);
      await submit();
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toContain("PRIVATE_");
      expect(JSON.parse(sent[0] ?? "").files).toEqual(proposed);
      const sha = createHash("sha256")
        .update(proposed["template.html"] ?? "")
        .digest("hex");
      expect(JSON.parse(proposed["manifest.json"] ?? "").payload.sha256).toBe(sha);
      if (process.env.TEMPLATE_TEST_OUTPUT) {
        const path = join(process.env.TEMPLATE_TEST_OUTPUT, browserName, "field-kit-costs");
        mkdirSync(path, { recursive: true });
        for (const file of files)
          writeFileSync(
            join(path, file),
            Buffer.from(proposed[file] ?? "", file === "preview.png" ? "base64" : "utf8"),
          );
      }
      await decide("changes-requested", "Replace the first label.");
      await previous(page, "Changes requested");
      await expect(page.getByText("Replace the first label.")).toBeVisible();
      await click(page, "Revise and resubmit");
      await page.getByLabel("Input 1", { exact: true }).fill("Notes");
      await click(page, "Review four files");
      await expect(page.getByText("Field notebooks · 138 → Notes · 138")).toBeVisible();
      await submit();
      await decide("approved", "Reviewed the fictional exercise.");
      await previous(page, "Approved for handoff");
      await expect(page.getByText(/separate gallery release/)).toBeVisible();
      await decide("published", "Fictional release rehearsal only.", "Approved for handoff");
      await previous(page, "Published");
      await expect(page.getByText("Published", { exact: true })).toBeVisible();
      expect(unexpected).toEqual([]);
    } finally {
      await admin.close();
      await hub.stop();
    }
  },
);

browserTest(
  "preserved design compares two inert layouts and submits only the inspected replacement",
  async ({ page, browserName, browser }) => {
    const origin = `http://hub.localhost:${OIDC_HUB_PORT}`;
    const hub = await startHubProcess({
      port: OIDC_HUB_PORT,
      env: { ADMIN_EMAILS: "reviewer@example.com", ALLOWED_EMAIL_DOMAINS: "example.com" },
    });
    const admin = await browser.newPage();
    try {
      const signIn = await page.request.post(`${origin}/api/dev/session`, {
        headers: { Origin: origin, "X-Hub-Request": "1" },
        data: { email: "creator@example.com" },
      });
      expect(signIn.status()).toBe(200);
      const unexpected: string[] = [];
      const { open, previous, decide } = reviewActions(origin, admin, unexpected, "studio-planning");
      const posts: string[] = [];
      page.on("pageerror", () => unexpected.push("page error"));
      await page.route("**/*", (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (request.method() === "POST") posts.push(request.postData() ?? "");
        if (url.origin === origin || url.protocol === "data:" || url.protocol === "blob:")
          return route.continue();
        unexpected.push(url.hostname);
        return route.abort();
      });
      await page.goto(origin);
      const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
      await click("Templates");
      const sample = readFileSync(
        new URL("../../../examples/template-conversion/workshop-capacity.html", import.meta.url),
        "utf8",
      )
        .replace("Print studio", "Alder Press")
        .replace("</style>", ".reset-icon { color: red }</style>")
        .replace(">Reset estimates</button>", '><span class="reset-icon">↺</span> Reset estimates</button>')
        .replace(
          "</main>",
          '<div data-nd-percent="day-one" style="width:0"></div><svg viewBox="0 0 100 100"><rect height="70" data-nd-height="day-one" data-nd-width="day-two"/></svg></main>',
        )
        .replace(
          "<head>",
          '<head><meta name="author" content="CANARY_AUTHOR"><style>:root{--retained:73%}</style>',
        )
        .replace(
          "<main>",
          '<main><!-- CANARY_INTERNAL --><img src="https://private.invalid/CANARY_IMAGE"><script type="application/json">{"id":"CANARY_ID"}</script>',
        );
      await page
        .getByLabel("Choose HTML file")
        .setInputFiles({ name: "CANARY_FILENAME.html", mimeType: "text/html", buffer: Buffer.from(sample) });
      await click("Keep my design");
      const comparison = page.getByRole("region", { name: "Design comparison" });
      const source = page.frameLocator('iframe[title="Source layout"]');
      const proposed = page.frameLocator('iframe[title="Proposed template"]');
      await expect(comparison.locator("iframe")).toHaveCount(2);
      await expect(source.getByText("Alder Press")).toBeVisible();
      await expect(proposed.locator("h1")).toHaveText("Compare two plans");
      await expect(proposed.locator("script")).toHaveCount(0);
      await expect(source.locator("script,img")).toHaveCount(0);
      await expect(comparison.locator("iframe").first()).toHaveAttribute("sandbox", "");
      await expect(page.getByText(/Custom JavaScript/)).toBeVisible();
      await page.getByText(/Retained styles, geometry and limits/).click();
      await expect(page.getByText(/--v1:73%/)).toBeVisible();
      await page.getByLabel("Template title").fill("Studio planning");
      await page.getByLabel("Gallery slug").fill("studio-planning");
      await page.getByLabel("Creator ID").fill("print-team");
      await page.getByLabel("Public credit").fill("Print Team");
      await click("Review four files");
      await expect(
        page.getByText("Compare and confirm the design before reviewing the files."),
      ).toBeVisible();
      const inspected = page.getByLabel(/I compared/);
      await inspected.check();
      await page.getByLabel("Field 1 name", { exact: true }).fill("turnout");
      await expect(inspected).not.toBeChecked();
      await page.getByLabel("Field 1 value", { exact: true }).fill("65.0");
      await page.getByLabel("Field 2 value", { exact: true }).fill("42");
      await click("Fictional rebuild");
      await click("Keep my design");
      await expect(page.getByLabel("Field 1 name", { exact: true })).toHaveValue("turnout");
      await expect(
        page
          .getByRole("group", { name: /· Readout$/ })
          .first()
          .getByLabel(/Field \d+ value/),
      ).toHaveValue("65");
      const values = [
        "Studio Lab",
        "Fictional data",
        "Can we host both groups?",
        "Try different estimates to see how full the studio will be.",
        "Attendance",
        "Morning",
        "Afternoon",
        "The white mark shows 80% capacity.",
        "Compare scenarios",
        "Morning guests",
        "Afternoon guests",
        "Planning assumptions",
        "We have room for 100 guests per session.",
      ];
      const fields = page.getByRole("group", { name: /· Text$/ });
      await expect(fields).toHaveCount(values.length);
      for (const [index, value] of values.entries())
        await fields
          .nth(index)
          .getByLabel(/Field \d+ value/)
          .fill(value);
      await expect(proposed.locator('rect[data-nd-width="turnout"]')).toHaveAttribute("width", "65");
      await expect(source.locator("h1")).toHaveText("How full is the studio?");
      await expect(proposed.locator("h1")).toHaveText("Can we host both groups?");
      await expect(proposed.locator("main")).toHaveCSS("max-width", "1040px");
      await expect(proposed.locator("div[data-nd-percent]")).toHaveAttribute("style", "width:65%");
      await expect(proposed.locator("rect[data-nd-height]")).toHaveAttribute("y", "5");
      await expect(proposed.locator("rect[data-nd-height]")).toHaveAttribute("width", "42");
      await inspected.check();
      await click("Review four files");
      await expect(page.getByRole("img", { name: /Starting values/ })).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      await fits(page);
      await evidence(page, `comparison-${browserName}`);
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await fits(page);
        await click("Source");
        await expect(source.locator("h1")).toBeVisible();
        await click("Template");
        await expect(proposed.locator("h1")).toHaveText("Can we host both groups?");
        await comparison.scrollIntoViewIfNeeded();
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
        );
        await evidence(page, `comparison-${width}-${browserName}`);
      }
      expect(posts).toHaveLength(0);
      await page.getByLabel(/I inspected/).check();
      await page.getByLabel(/I can distribute/).check();
      await click("Submit for review");
      await expect(page.getByText("Pending review", { exact: true })).toBeVisible();
      expect(posts).toHaveLength(1);
      const sent = JSON.parse(posts[0] ?? "").files;
      expect(JSON.stringify(sent)).not.toMatch(/CANARY|private\.invalid|Alder Press|How full is the studio/);
      expect(sent["template.html"]).toContain('data-nd-input="turnout"');
      expect(sent["template.html"]).toContain('data-nd-width="turnout" width="65"');
      expect(sent["template.html"]).toContain("grid-template-columns:3fr 2fr");
      expect(unexpected).toEqual([]);
      if (process.env.TEMPLATE_TEST_OUTPUT) {
        const path = join(process.env.TEMPLATE_TEST_OUTPUT, browserName, "studio-planning");
        mkdirSync(path, { recursive: true });
        for (const file of files)
          writeFileSync(
            join(path, file),
            Buffer.from(sent[file], file === "preview.png" ? "base64" : "utf8"),
          );
      }
      await open(admin, "reviewer@example.com");
      await decide("changes-requested", "Adjust the morning count.");
      await page.setViewportSize({ width: 1280, height: 800 });
      await previous(page, "Changes requested");
      await click("Revise and resubmit");
      await expect(page.getByLabel("Field 1 name", { exact: true })).toHaveValue("turnout");
      await expect(source.locator("h1")).toHaveText("Can we host both groups?");
      await page.getByLabel("Field 1 value", { exact: true }).fill("67");
      await expect(proposed.locator("rect[data-nd-height]")).toHaveAttribute("y", "3");
      await expect(proposed.locator('rect[data-nd-width="turnout"]')).toHaveAttribute("width", "67");
      await inspected.check();
      await click("Review four files");
      await page.getByLabel(/I inspected/).check();
      await page.getByLabel(/I can distribute/).check();
      await click("Submit for review");
      await expect(page.getByText("Pending review", { exact: true })).toBeVisible();
      expect(posts).toHaveLength(2);
      expect(JSON.parse(posts[1] ?? "").files["template.html"]).toContain(
        'data-nd-width="turnout" width="67"',
      );
      expect(unexpected).toEqual([]);
    } finally {
      await admin.close();
      await hub.stop();
    }
  },
);
