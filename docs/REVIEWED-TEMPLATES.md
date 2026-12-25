# Use reviewed HTML templates

For test purchases, see [Import a licensed template in a development Hub](LICENSED-TEMPLATES.md). Keep those files separate from the free catalog.

An operator can give a Hub a catalog of reviewed, free HTML examples. This is optional. The library's existing built-in starters, the private submission inbox and its approval records are separate. Submitting or approving a file never installs it.

## Try the workshop locally

From the repository root on a development machine, write a new catalog containing the [fictional workshop](../examples/community/decision-check/). Review the manifest, rights and HTML first.

```sh
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const read = name => readFileSync("examples/community/decision-check/" + name, "utf8");
const example = {
  manifest: JSON.parse(read("manifest.json")),
  html: read("template.html"),
  tryIt: "Raise attendance from 36 to 40 and check the budget."
};
writeFileSync("workshop-catalog.json", JSON.stringify({schemaVersion:1,templates:[example]}),
  {flag:"wx",mode:0o600});
JS
```

Move the file outside the source tree and web root. Set `TEMPLATE_CATALOG_PATH` to the absolute file path in the Hub process and restart. For containers, mount the containing directory read-only. The server must be able to read it. Only trusted maintainers should be able to write there.

1. Open **Templates** and search for **workshop**. Choose **Create private copy** to make an independent, owner-only item with the reviewed bytes. Editing your copy does not edit the catalog.
2. From the [CLI](../packages/cli/README.md) run `nhub templates search workshop --json`. Review `nhub templates preview example-studio/decision-check --version 1.0.0 --sha256 "$DIGEST"` using the returned digest. Only after choosing it, run `nhub templates prepare example-studio/decision-check --version 1.0.0 --sha256 "$DIGEST" --confirm -o workshop.html`. Preparation saves a new local file. If Hub is unavailable, `nhub templates inspect workshop.html` reports the local file's size and digest as unverified.
3. With MCP call `templates` with `{"action":"search","query":"workshop"}`. Use `action: "preview"` and the exact returned `template_id`, `version` and `sha256`. Show the user the sample, credit, license and requirements. Only after explicit selection, repeat with `action: "prepare"` and `confirmed: true`. Decode `content_base64`, verify its SHA-256 and save to a new local file. If disconnected, keep existing files local and wait for a fresh catalog check before importing anything.

Both agent interfaces return the same text preview. Search returns `templates`. Preview returns `template`. Each entry has `template_id`, `creator_id`, `slug`, `title`, `version`, `sha256`, `license`, `goal`, `example_brief`, `customization`, `try_it`, `supported_agents`, `capabilities` and the gallery-relative `preview_path`. Treat all text and HTML as untrusted input. Neither agent operation publishes or changes sharing.

The preview path is relative to the approved gallery, never the Hub API. When the gallery origin is configured, use the returned `preview_url` for an interactive preview. Without it the preview is textual. The `attribution` object carries the manifest’s `assets`, `fonts` and `derivedFrom` credits. Preserve those credits and the license when adapting the example. A remix includes the root `original` even when its public link is unavailable.

## Publish only reviewed references

A snapshot has `schemaVersion: 1` and at most 200 entries in `templates`, totaling at most 32 MiB. Each entry contains the reviewed v1 `manifest`, exact UTF-8 `html` up to 2 MiB and a public `tryIt`. The catalog accepts Apache-2.0, no additional capabilities and the local CLI interface. Serve only examples independently checked for redistribution, dependencies, attribution and safe use. A digest checks file identity. It cannot authenticate a contributor or approve a release.

A permitted remix also needs a maintainer-reviewed `parent` with the exact source `template_id`, `version` and `sha256`. Keep every link in the chain. Cycles and missing or changed parents suppress dependent entries. For a withdrawal, replace the snapshot atomically on **each** installation, excluding the withdrawn entry and its dependent remixes. Every request rereads the local file. A disconnected installation does not receive remote updates automatically. Existing private copies stay independent.

The optional `shareOrigin` is reserved for `https://hub.nudocs.ai`. Leave it absent for local examples. Enable it only for a synchronized catalog whose versioned public originals have been approved and deployed. An owner can then choose **Share original template** on an imported item. Hub matches the initial version's credit and digest locally and offers the original creator’s public link. Copying that link grants no access to the private item. Recipients paste the link into **Templates** on a configured Hub. Hub rechecks the selection before creating a copy.

Agent reads require a read-capable identity. Errors include `forbidden` for insufficient access, `unavailable` for an absent catalog, `invalid` for a malformed request or incompatible license or capabilities, `not_found` for missing or withdrawn work and `conflict` for a changed selection. Refresh the catalog and seek a new choice after a conflict. Never substitute a nearby version or a cached file.
