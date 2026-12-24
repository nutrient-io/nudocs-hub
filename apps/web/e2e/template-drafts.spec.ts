import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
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
        .getByRole("button", { name: new RegExp(`field-kit-costs.*${label}`) })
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
          slug: "field-kit-costs",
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
