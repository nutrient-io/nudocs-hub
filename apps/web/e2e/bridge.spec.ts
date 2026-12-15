// The bridge, end to end (step 5; docs/ARCHITECTURE.md "Build order", step 5): a page
// published by an agent calls `hub.call("none.none", {})`; the call goes through the real relay
// (the page's script, the interactive shim, the app page's broker, api.bridge) to the real hub,
// whose registry is empty in this build, so its answer is the error `unknown_method`, the one
// answer a build without a module can give. Gates and polls only: the bridge's request and the
// render are awaited with waitForResponse, the page's text with toHaveText.

import { BRIDGE_PROTOCOL_VERSION, bridgeErrorBody } from "@artifact-hub/sandbox/client";
import {
  agentPublishHtml,
  devSignIn,
  expect,
  innerLocator,
  sessionToken,
  test,
  uniqueEmail,
  waitForArtifact,
} from "./fixtures";

/** Shows `hub.capabilities` and what one call of a method no hub serves settles with. */
const PAGE = `<p id="caps">pending</p><p id="frozen">pending</p><p id="result">pending</p>
<script>
  document.getElementById("caps").textContent = JSON.stringify(hub.capabilities);
  document.getElementById("frozen").textContent =
    String(Array.isArray(hub.capabilities) && Object.isFrozen(hub.capabilities) && Object.isFrozen(hub));
  hub.call("none.none", {}).then(
    function (v) { document.getElementById("result").textContent = "resolved " + JSON.stringify(v); },
    function (e) { document.getElementById("result").textContent = "rejected " + JSON.stringify(e); }
  );
</script>`;

test("B-hub. a call from a page reaches the real hub through the relay and is answered unknown_method; hub.capabilities is an empty frozen array", async ({
  page,
  request,
}) => {
  const alice = uniqueEmail("alice");
  await devSignIn(page, alice);
  const token = await sessionToken(page);
  const pub = await agentPublishHtml(request, token, {
    title: "Bridge probe",
    html: PAGE,
    data_class: "working",
  });

  const rendered = page.waitForResponse(
    (r) => r.url().includes(`/api/items/${pub.item.id}/versions/`) && r.url().endsWith("/render"),
  );
  // The hub's answer is recorded as it passes through, by the test's own fetch of it. Reading it
  // afterwards with `response.text()` asks the browser's debugging protocol for a body the app has
  // already read through a stream reader, and Chromium does not always still hold it ("No data
  // found for resource with given identifier": CI run 46210596873 on main).
  const bridged: {
    url: string;
    method: string;
    headers: Record<string, string>;
    sent: string | null;
    status: number;
    body: string;
  }[] = [];
  await page.route("**/bridge", async (route) => {
    const sent = route.request();
    const response = await route.fetch();
    const body = await response.text();
    bridged.push({
      url: sent.url(),
      method: sent.method(),
      headers: sent.headers(),
      sent: sent.postData(),
      status: response.status(),
      body,
    });
    await route.fulfill({ response, body });
  });
  await page.goto(`/i/${pub.item.id}`);
  const render = (await (await rendered).json()) as {
    render_id: string;
    capabilities: string[];
    html: string;
  };
  await waitForArtifact(page);

  // What the page shows: the call rejected with the protocol's own unknown_method error.
  const inner = innerLocator(page);
  await expect(inner.locator("#result")).toHaveText(
    `rejected ${JSON.stringify(bridgeErrorBody("unknown_method"))}`,
  );
  await expect(inner.locator("#caps")).toHaveText("[]");
  await expect(inner.locator("#frozen")).toHaveText("true");

  // What travelled: one POST to the real hub's route for this item and version, the call the
  // page's script wrote, with the render's id in its header; the hub's answer, exactly.
  expect(bridged.map((b) => [b.method, b.url.endsWith("/bridge")])).toEqual([["POST", true]]);
  const [res] = bridged;
  if (!res) throw new Error("no bridge request was seen");
  expect(res.url).toContain(`/api/items/${pub.item.id}/versions/${pub.version.id}/bridge`);
  expect(res.status).toBe(400);
  expect(res.body).toBe(JSON.stringify({ ok: false, error: bridgeErrorBody("unknown_method") }));
  expect(res.headers["x-hub-render"]).toBe(render.render_id);
  expect(res.headers["x-hub-request"]).toBe("1");
  const call = JSON.parse(res.sent ?? "null") as Record<string, unknown>;
  expect(Object.keys(call).sort()).toEqual(["hub", "id", "method", "params", "v"]);
  expect([call.hub, call.v, call.method, call.params]).toEqual([
    "call",
    BRIDGE_PROTOCOL_VERSION,
    "none.none",
    {},
  ]);
  expect(render.capabilities).toEqual([]);

  // The render id stays in the app page: it is not in the prepared HTML, nor anywhere the
  // artifact can read.
  expect(render.html).not.toContain(render.render_id);
  const seen = await inner
    .locator("html")
    .evaluate(() => [
      document.documentElement.outerHTML,
      location.href,
      document.baseURI,
      document.referrer,
      window.name,
    ]);
  for (const s of seen) expect(s).not.toContain(render.render_id);
});
