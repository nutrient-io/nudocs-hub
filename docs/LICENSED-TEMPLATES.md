# Import a licensed template in a development Hub

**Local sandbox only.** Use a source build with fictional accounts and test files. The reader is disabled by default. Hub refuses the setting in production. This feature has no live checkout, vendor connection or payment credentials.

## Operator setup

1. Choose an isolated development Hub on loopback. Sign in as the intended test buyer. Use the canonical user ID from the signed-in `GET /api/me` response. Do not rely on an email, a browser redirect or an order number as evidence.
2. Use an independent trusted operator to verify the test seller's order and the exact reviewed package. The operator writes an active-delivery snapshot to a private directory outside the web root. Point `TEMPLATE_DELIVERIES_PATH` at that file and restart the Hub. For containers mount the containing directory read-only so atomic file replacement is visible. Never use the [free catalog](REVIEWED-TEMPLATES.md) as the delivery file.
3. The Hub trusts this local file as the authority for the specific test installation. Protect the directory and file from all other writers. The reader cannot authenticate an external seller, detect a restored older snapshot or establish payment by itself. Do not accept uploaded receipts or a user-selected filesystem path.

## Import privately

Open **Templates** in the library and select **Refresh deliveries**. Verify the seller ID, license, version and selected file. Choose **Import privately** to create a new restricted HTML item. Every deliberate import makes a separate copy. If a response is lost, check your library before repeating the action. No organization or guest access is granted and no automatic external cover request is made by the import.

Other accounts, the CLI and MCP cannot retrieve the licensed delivery. The imported artifact follows the normal Hub rules for private items. The owner remains responsible for any later sharing, agent access, processing or downloads under the license.

## Test the reader with a fictional delivery

The operator can use the following isolated fixture to test the import stage alone. This does not verify a purchase. Run on a trusted local machine, use an unused path and keep it out of the source tree. Replace the two environment variables with the test user's canonical ID and a private file path.

```sh
node --input-type=module <<'JS'
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const buyerId = process.env.TEST_BUYER_ID;
assert.match(buyerId, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const html = "<!doctype html><title>Test plan</title><h1>Fictional plan</h1>";
const hash = text => createHash("sha256").update(text).digest("hex");
const order = {
  orderId: "test-order", buyerId, sellerId: "sample-studio",
  offerId: "test-plan", version: "1.0.0", licenseId: "individual",
  reviewDigest: hash("Fictional local review"), status: "delivered",
  files: [{id:"plan", title:"Test plan", version:"1.0.0", sha256:hash(html), html}]
};
writeFileSync(process.env.TEMPLATE_DELIVERIES_PATH,
  JSON.stringify({schemaVersion:1,mode:"sandbox",deliveries:[order]}),
  {flag:"wx", mode:0o600});
JS
```

## Delivery and removal

The operator publishes only completed, active orders. Each order has a unique order ID, buyer binding, seller, offer, version, license and digest of the reviewed terms and bundle. Each file has its own ID, title, version and digest. Use one to eight distinct HTML files per order, at most 2 MiB each and at most 32 MiB for the UTF-8 snapshot. Each selection rechecks the current user, order, exact release, license, file and the SHA-256 of every file in the bundle. A mismatched receipt or damaged file cannot be imported. A malformed snapshot can interrupt all imports until the operator repairs it.

On refund, withdrawal or revocation, atomically replace the file with a fresh snapshot excluding that order. To withdraw all deliveries, use `{"schemaVersion":1,"mode":"sandbox","deliveries":[]}`. Do this on every installation. A stale snapshot persists until replaced. Existing independent items and previously downloaded files remain where their owners saved them. The Hub cannot remotely retract those copies.

To end the rehearsal, remove the environment setting, restart the Hub and retire the private test files.
