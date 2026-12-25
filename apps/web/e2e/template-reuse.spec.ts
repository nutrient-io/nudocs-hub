import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { OIDC_HUB_PORT } from "./env";
import { startHubProcess } from "./hubProcess";

test("reuse points to a reviewed original without granting access to the private remix", async ({
  page,
  browser,
  browserName,
}, info) => {
  const dir = mkdtempSync(join(tmpdir(), "hub-reuse-"));
  const path = join(dir, "catalog.json");
  const sample = new URL("../../../examples/community/decision-check/", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL("manifest.json", sample), "utf8"));
  const html = readFileSync(new URL("template.html", sample), "utf8");
  function listing(
    slug: string,
    title: string,
    source: string,
    parent?: { template_id: string; sha256: string; version: string },
  ) {
    const sha256 = createHash("sha256").update(source).digest("hex");
    const creatorId = slug === "decision-check" ? "example-studio" : "studio-two";
    const templateId = `${creatorId}/${slug}`;
    const entry = {
      parent,
      manifest: {
        ...manifest,
        slug,
        title,
        templateId,
        creatorId,
        preview: { path: `/template-previews/${slug}/`, sha256 },
        payload: { path: `/templates/${slug}/original.txt`, sha256 },
      },
      html: source,
      tryIt: "Set attendance to 40 guests.",
    };
    return { entry, pin: { template_id: templateId, version: manifest.version as string, sha256 } };
  }
  const root = listing("decision-check", "Decision check", html);
  const second = listing("planning", "Planning", `${html}\n`, root.pin);
  const third = listing("retreat", "Retreat budget", `${html}\n\n`, second.pin);
  const save = (templates: unknown[]) =>
    writeFileSync(
      path,
      JSON.stringify({ schemaVersion: 1, shareOrigin: "https://hub.nudocs.ai", templates }),
    );
  save([root.entry, second.entry, third.entry]);
  const origin = `http://hub.localhost:${OIDC_HUB_PORT}`;
  const hub = await startHubProcess({ port: OIDC_HUB_PORT, env: { TEMPLATE_CATALOG_PATH: path } });
  const other = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const headers = { Origin: origin, "X-Hub-Request": "1" };
  const click = (p: Page, name: string) => p.getByRole("button", { name, exact: true }).click();
  async function enter(p: Page, who: string) {
    expect(
      (
        await p.request.post(`${origin}/api/dev/session`, { headers, data: { email: `${who}@nutrient.io` } })
      ).status(),
    ).toBe(200);
    await p.goto(origin);
    await click(p, "Templates");
  }
  const shot = async (p: Page, tag: string) => {
    const name = `template-${tag}-${browserName}.png`;
    await p.screenshot({
      path: process.env.TEMPLATE_TEST_OUTPUT
        ? join(process.env.TEMPLATE_TEST_OUTPUT, name)
        : info.outputPath(name),
    });
  };
  try {
    expect(
      (await other.request.post(`${origin}/api/templates`, { headers, data: { action: "search" } })).status(),
    ).toBe(401);
    await enter(page, "sender");
    await page.getByLabel("Search or paste").fill("Retreat");
    await expect(page.getByText(/Original by example-studio/)).toBeVisible();
    await click(page, "Create private copy");
    await expect(page).toHaveURL(/\/i\/[^/?#]+$/);
    const privateUrl = page.url();
    const item = `${origin}/api/items/${privateUrl.split("/").at(-1)}`;
    const changes = await page.request.post(`${item}/versions`, {
      headers,
      data: { kind: "html", title: "Private retreat", html: "<h1>PRIVATE_RESULT</h1>" },
    });
    expect(changes.status()).toBe(201);
    const grants = await (await page.request.get(`${item}/grants`)).json();
    await page.reload();
    await page.getByTestId("title-menu-trigger").click();
    await click(page, "Share original template");
    const link = `https://hub.nudocs.ai/templates/use/example-studio/decision-check/1.0.0/${root.pin.sha256}/`;
    await expect(page.getByLabel("Public template link")).toHaveValue(link);
    await expect(page.getByRole("dialog")).not.toContainText(/Retreat|PRIVATE_RESULT|sender@/);
    await shot(page, "original");
    await enter(other, "recipient");
    const find = other.getByLabel("Search or paste");
    await find.fill(`${link}?private=1`);
    await expect(other.getByText(/No current template/)).toBeVisible();
    await find.fill(link);
    await expect(other.getByRole("button", { name: "Create private copy" })).toHaveCount(1);
    await expect(other.getByText("Decision check", { exact: true })).toBeVisible();
    await shot(other, "recipient");
    await click(other, "Create private copy");
    await expect(other).toHaveURL(/\/i\/[^/?#]+$/);
    expect(other.url()).not.toEqual(privateUrl);
    const copy = `${origin}/api/items/${other.url().split("/").at(-1)}`;
    expect((await other.request.get(item)).ok()).toBe(false);
    expect((await page.request.get(copy)).ok()).toBe(false);
    const current = await (await other.request.get(`${copy}/versions`)).json();
    expect(current.versions).toHaveLength(1);
    expect(current.versions[0].sha256).toBe(root.pin.sha256);
    expect(current.versions[0].message).toBe("From template example-studio/decision-check v1.0.0");
    expect(await (await page.request.get(`${item}/grants`)).json()).toEqual(grants);
    await other.goto(origin);
    await click(other, "Templates");
    await find.fill(link);
    await expect(
      other.getByTestId("template-dialog").getByText("Decision check", { exact: true }),
    ).toBeVisible();
    save([second.entry, third.entry]);
    await click(other, "Create private copy");
    await expect(other.getByText(/No current template/)).toBeVisible();
    expect((await (await other.request.get(`${origin}/api/items`)).json()).items).toHaveLength(1);
    await page.reload();
    await page.getByTestId("title-menu-trigger").click();
    await click(page, "Share original template");
    await expect(page.getByText(/No current public original/)).toBeVisible();
    await expect(page.getByLabel("Public template link")).toHaveCount(0);
  } finally {
    await other.close();
    await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
