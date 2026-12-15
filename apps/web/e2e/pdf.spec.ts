import { APP_ORIGIN } from "./env";
import { devSignIn, expect, openItemChrome, PDF_BYTES, test, uniqueEmail } from "./fixtures";

test("17c. Compare on a PDF version opens the markup comparison; versions uploaded by hand have no recorded markup and the dialog says so, and says an unreadable copy apart", async ({
  page,
}) => {
  await devSignIn(page, uniqueEmail("compare"));
  const headers = { Origin: APP_ORIGIN, "X-Hub-Request": "1" };
  const pub = await page.request.post("/api/items", {
    headers,
    multipart: {
      kind: "pdf",
      title: "Compare me",
      file: { name: "c.pdf", mimeType: "application/pdf", buffer: PDF_BYTES },
    },
  });
  expect(pub.status()).toBe(201);
  const itemId = ((await pub.json()) as { item: { id: string } }).item.id;
  const v2 = await page.request.post(`/api/items/${itemId}/versions`, {
    headers,
    multipart: { file: { name: "c2.pdf", mimeType: "application/pdf", buffer: PDF_BYTES } },
  });
  expect(v2.status()).toBe(201);

  await page.goto(`/i/${itemId}`);
  await openItemChrome(page);
  await page.getByRole("button", { name: "Compare version 2 with version 1" }).click();
  const dialog = page.getByTestId("compare-dialog");
  await expect(dialog).toContainText("Markup changes from version 1 to version 2");
  await expect(page.getByTestId("compare-not-recorded")).toContainText(
    "version 1 and version 2 was not recorded",
  );
  await expect(page.getByTestId("compare-not-recorded")).toContainText(
    "The browser’s read-only PDF preview does not record markup.",
  );
  await expect(page.getByTestId("compare-not-recorded")).not.toContainText("Edit markup");
  await expect(page.getByRole("button", { name: /Compare version 1/ })).toHaveCount(0);

  // Distinguish an outage from unrecorded markup without contacting a provider.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.route("**/api/items/*/compare?*", async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { from: { source: string } };
    await route.fulfill({ response: res, json: { ...body, from: { ...body.from, source: "unavailable" } } });
  });
  await page.getByRole("button", { name: "Compare version 2 with version 1" }).click();
  await expect(page.getByTestId("compare-unavailable")).toHaveText(
    "The markup of version 1 could not be read right now, so the two cannot be compared. Try again in a moment.",
  );
  await expect(page.getByTestId("compare-not-recorded")).toContainText("version 2 was not recorded");
  await expect(page.getByTestId("compare-not-recorded")).not.toContainText("version 1");

  // An older hub (during a rolling deploy) sent form values raw: a multiselect's list, an object.
  // They are shown as JSON, so ["A","BC"] and ["AB","C"] do not both read "ABC".
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.unroute("**/api/items/*/compare?*");
  await page.route("**/api/items/*/compare?*", async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { from: object; to: object };
    await route.fulfill({
      response: res,
      json: {
        ...body,
        comparable: true,
        from: { ...body.from, source: "saved" },
        to: { ...body.to, source: "saved" },
        form_fields: [
          { name: "multi", from: ["A", "BC"], to: ["AB", "C"] },
          { name: "shape", from: { x: 1 }, to: null },
        ],
      },
    });
  });
  await page.getByRole("button", { name: "Compare version 2 with version 1" }).click();
  await expect(page.getByTestId("compare-result")).toContainText('multi: “["A","BC"]” → “["AB","C"]”');
  await expect(page.getByTestId("compare-result")).toContainText('shape: “{"x":1}” → “”');

  // A state recorded from a working copy is named as such, and marks matched only by content
  // (two uploads named them differently) are said to be so, not listed as removed and added.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.unroute("**/api/items/*/compare?*");
  await page.route("**/api/items/*/compare?*", async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { from: object; to: object };
    await route.fulfill({
      response: res,
      json: {
        ...body,
        comparable: true,
        from: { ...body.from, source: "working_copy" },
        to: { ...body.to, source: "viewer_copy" },
        unchanged: 2,
        matched_by_content: 2,
      },
    });
  });
  await page.getByRole("button", { name: "Compare version 2 with version 1" }).click();
  await expect(page.getByTestId("compare-result")).toContainText(
    "Version 1: recorded when “Edit markup” was opened on it. Version 2: read from the PDF viewer's copy.",
  );
  await expect(page.getByTestId("compare-matched-by-content")).toContainText(
    "2 marks have no name, and the two versions' markup was read from two different copies of the PDF, so they were matched by content",
  );
  await expect(page.getByTestId("compare-none")).toContainText("2 marks the same");
});
