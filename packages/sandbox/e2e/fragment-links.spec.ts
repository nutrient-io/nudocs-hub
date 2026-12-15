import { expect, test } from "@playwright/test";
import { getLogs, login, openArtifact, resetLogs, waitForArtifact } from "./helpers.js";

for (const mode of ["interactive", "static"]) {
  test(`TOC links scroll within the ${mode} artifact without loading the shim`, async ({ page }) => {
    await login(page, "alice");
    await openArtifact(page, `toc${mode}`);
    const art = await waitForArtifact(page);
    const nonce = await art.evaluate(() => (window as unknown as { tocNonce?: number }).tocNonce);
    await resetLogs();

    await art.getByRole("link", { name: "Read the section" }).click();
    await expect.poll(() => art.evaluate(() => window.scrollY)).toBeGreaterThan(1000);
    await expect(art.locator("#section")).toBeInViewport();
    expect(art.url()).toBe("about:srcdoc#section");
    expect(await art.evaluate(() => (window as unknown as { tocNonce?: number }).tocNonce)).toBe(nonce);

    await art.getByRole("link", { name: "Back to top" }).click();
    await expect.poll(() => art.evaluate(() => window.scrollY)).toBe(0);
    const logs = await getLogs();
    expect(logs.content).toEqual([]);
    expect(logs.evil).toEqual([]);
  });
}
