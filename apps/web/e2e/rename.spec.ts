import { agentPublishHtml, devSignIn, expect, sessionToken, shareWith, test, uniqueEmail } from "./fixtures";

test("owner and editor can rename an item from the More actions menu without creating a version, updating title, tab, Activity, and Library", async ({
  page,
  request,
  person,
  watch,
}) => {
  const ownerEmail = uniqueEmail("rename-owner");
  await devSignIn(page, ownerEmail);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, {
    title: "Draft Placeholder",
    html: "<!doctype html><main><h1>Spec Content</h1></main>",
  });
  const editor = await person("rename-editor");
  const viewer = await person("rename-viewer");
  const commenter = await person("rename-commenter");
  await shareWith(page, pub.item.id, [
    { email: editor.email, role: "editor" },
    { email: viewer.email, role: "viewer" },
    { email: commenter.email, role: "commenter" },
  ]);

  // Owner opens the item and sees Rename in the More actions menu.
  await page.goto(`/i/${pub.item.id}`);
  await expect(page.getByTestId("item-title")).toHaveText("Draft Placeholder");
  await expect(page).toHaveTitle("Draft Placeholder · NuDocs Hub");
  await expect(page.getByTestId("version-chip")).toHaveText("v1");

  await page.getByTestId("title-menu-trigger").click();
  await expect(page.getByTestId("title-menu-rename")).toBeVisible();
  await page.getByTestId("title-menu-rename").click();

  const dialog = page.getByTestId("rename-dialog");
  await expect(dialog).toBeVisible();
  const input = dialog.getByLabel("Title");
  const submit = dialog.getByTestId("rename-dialog-submit");

  // Save is disabled when unchanged, empty, or over 200 characters.
  await expect(submit).toBeDisabled();
  await input.fill("   ");
  await expect(submit).toBeDisabled();
  await input.fill("x".repeat(201));
  await expect(submit).toBeDisabled();
  await expect(dialog).toContainText("201/200");

  // Save a valid new title.
  await input.fill("Q4 Architecture Spec");
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(dialog).toBeHidden();

  // Header title, browser tab, and version chip update without creating a v2.
  await expect(page.getByTestId("item-title")).toHaveText("Q4 Architecture Spec");
  await expect(page).toHaveTitle("Q4 Architecture Spec · NuDocs Hub");
  await expect(page.getByTestId("version-chip")).toHaveText("v1");

  // Activity tab records the rename with from -> to wording.
  await page.getByTestId("toggle-chrome").click();
  await page.getByRole("tab", { name: "Activity" }).click();
  await expect(page.getByTestId("activity-list")).toContainText(
    "renamed the item from “Draft Placeholder” to “Q4 Architecture Spec”",
  );
  await page.getByRole("tab", { name: /Versions/ }).click();
  await expect(page.getByRole("tab", { name: "Versions (1)" })).toBeVisible();

  // Navigating back to Library shows the new title and finds it via search.
  await page.getByTestId("item-back-to-library").click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId("library-table").getByText("Q4 Architecture Spec")).toBeVisible();
  await expect(page.getByText("Draft Placeholder")).toHaveCount(0);

  // Editor also sees Rename and can rename the item.
  await editor.page.goto(`/i/${pub.item.id}`);
  await expect(editor.page.getByTestId("item-title")).toHaveText("Q4 Architecture Spec");
  await editor.page.getByTestId("title-menu-trigger").click();
  await expect(editor.page.getByTestId("title-menu-rename")).toBeVisible();
  await editor.page.getByTestId("title-menu-rename").click();
  const editorDialog = editor.page.getByTestId("rename-dialog");
  await editorDialog.getByLabel("Title").fill("Final Architecture Spec");
  await editorDialog.getByTestId("rename-dialog-submit").click();
  await expect(editorDialog).toBeHidden();
  await expect(editor.page.getByTestId("item-title")).toHaveText("Final Architecture Spec");
  await expect(editor.page).toHaveTitle("Final Architecture Spec · NuDocs Hub");

  // Viewer and commenter do NOT see Rename in the More actions menu.
  for (const member of [viewer, commenter]) {
    await member.page.goto(`/i/${pub.item.id}`);
    await expect(member.page.getByTestId("item-title")).toHaveText("Final Architecture Spec");
    await member.page.getByTestId("title-menu-trigger").click();
    await expect(member.page.getByTestId("title-menu")).toBeVisible();
    await expect(member.page.getByTestId("title-menu-rename")).toHaveCount(0);
  }

  expect(watch.problems).toEqual([]);
});
