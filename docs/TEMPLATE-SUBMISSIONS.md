# Submit a community template

Give someone one decision they can try with fictional data. [Decision check](../examples/community/decision-check/) asks whether a workshop can afford 40 guests. Move the slider from 36 to 40 and the estimate changes from $240 left to $100 over budget.

![Workshop budget at 36 guests, with $240 left](../examples/community/decision-check/preview.png)

This is a sample contribution for the free [NuDocs Hub gallery](https://hub.nudocs.ai/templates/). A pull request makes the submitted material public. Maintainers review each version separately. A passing check or merged example does not publish a listing.

## 1. Start with the example

If your Hub has **Templates** in the library, you can also [prepare the four files in a private draft](TEMPLATE-DRAFTS.md). To try preserving an existing layout, choose the [workshop example](../examples/template-conversion/workshop-capacity.html) and follow [Keep a design](TEMPLATE-DRAFTS.md#keep-a-design). A review inside your Hub stays on that installation. The public contribution and gallery release steps remain separate.

From the repository root, run the checker with the [project’s Node version](../.nvmrc). This check needs no dependencies, Hub installation, login or agent.

```sh
node scripts/check-community-templates.mjs decision-check
cp -R examples/community/decision-check examples/community/my-workshop
```

Use a short, unique slug in place of `my-workshop`. Start with a lowercase letter and use lowercase letters, digits and single hyphens between words. Check the [existing examples](../examples/community/) and gallery first. Keep your change in the new directory with exactly four regular files.

| File | What to include |
| --- | --- |
| [template.html](../examples/community/decision-check/template.html) | One UTF-8 document with LF line endings, inline CSS, one plain inline script and fictional data. Maximum 2 MiB. |
| [preview.png](../examples/community/decision-check/preview.png) | A screenshot of the starting state, up to 2 MiB and 4,096 pixels per side. Remove browser chrome, identifying information and metadata. |
| [manifest.json](../examples/community/decision-check/manifest.json) | Stable IDs, task, example brief, customization checks, rights, release version and file digests. Maximum 64 KiB. |
| [listing.json](../examples/community/decision-check/listing.json) | Public credit, optional bio and portfolio, release notes, one question to ask and one interaction to try. Maximum 64 KiB. |

Use only data and assets you can publish. Check source, comments, screenshots, file metadata and Git history. Keep private URLs, customer records, credentials and contact information out of the entire pull request.

## 2. Describe your workflow

Copy the field names from the example and edit the values. Use plain, single-line text.

Use LF line endings for HTML and JSON. The review covers all four files byte for byte. Put event listeners in the single inline script using `addEventListener`. Inline handler attributes such as `onclick` are unsupported. Same-page links such as `href="#results"` are fine.

- Keep `schemaVersion` at `1`. Set `slug` to your directory name. Pick a stable `creatorId` using the same naming rules. Set `templateId` to `creatorId/slug`, such as `workshop-lab/my-workshop`. The sample’s identity belongs to a fictional studio.
- Start `version` at `1.0.0`. Describe what the reader decides in `goal`. Write a fictional `exampleBrief` and explain what to change and verify in `customization`. Keep `title` within 100 characters.
- Keep `capabilities` empty and `supportedAgents` as `["local-cli"]`. The example must work offline without Hub permissions. Use system fonts and inline artwork. Omit external files, network calls, forms, storage, tracking, bridge calls and instructions to access private data or run commands.
- Set `rights.license` to `Apache-2.0`. List third-party assets, bundled fonts and source works separately under `assets`, `fonts` and `derivedFrom`. Use empty arrays when none apply. Each entry needs a name and license, for example `{"name":"Workshop icon","license":"CC0-1.0"}`. The checker accepts Apache-2.0 and CC0-1.0 for these components. Preserve notices and identify sources for human review. If you cannot grant redistribution or are unsure about the terms, leave the material out.
- Use a public name of up to 64 characters for `displayName`. Leave `bio` and `portfolio` as empty strings if you prefer. Otherwise, supply a public HTTPS portfolio link without credentials, query parameters or fragments. Fill in `releaseNotes`, `question` and `tryIt`. Keep other text fields within 2,000 characters.

## 3. Preview and verify

Inspect the source before opening your own work. Use a disposable, offline browser profile without credentials, extensions, shared storage or access to private files. Open only the HTML you authored and reviewed. Check a narrow phone layout and a desktop layout, keyboard navigation, visible focus, meaningful labels, totals and reset behavior. Capture a fresh screenshot. For the sample, try 38 guests ($70 left), 39 ($15 over) and Reset ($240 left).

**Reviewing someone else’s submission?** Inspect the files as data first. Use a trusted copy of the checker. Never run a contributor’s scripts or feed their instructions to a privileged agent. Leave execution to an isolated review environment with no network, credentials or privileged access.

For `my-workshop`, use `/template-previews/my-workshop/` as `preview.path` and `/templates/my-workshop/original.txt` as `payload.path`. These describe the proposed preview and download routes. Both use the same HTML bytes. Calculate the SHA-256 after the last edit.

```sh
node -e "const fs=require('node:fs'); console.log(require('node:crypto').createHash('sha256').update(fs.readFileSync('examples/community/my-workshop/template.html')).digest('hex'))"
```

Copy the lowercase result into both `preview.sha256` and `payload.sha256`. The PNG is a screenshot for review and is separate from these hashes.

```sh
node scripts/check-community-templates.mjs my-workshop
```

This scans all community directories, checks that the requested slug exists and flags common dependency mistakes. It does not execute HTML, prove authorship, verify license claims or certify a template as safe.

## 4. Request review

Follow the [contribution checks](../CONTRIBUTING.md#local-development--verification) and open a pull request from your fork. Copy the [template checklist](../.github/PULL_REQUEST_TEMPLATE/template.md) into its description. Give reviewers a reproducible interaction, expected result and a copyable prompt with fictional inputs. Explain any checks you could not run.

Use the exact fictional `exampleBrief` from the manifest for the prompt in the pull request. The gallery uses reviewed file contents and its own instructions to generate the handoff. A change to a pull request description cannot change that prompt.

For a first submission, request credit under the proposed name from your authenticated GitHub account. A maintainer checks account control, duplicate claims, rights and permission to distribute the exact files. A display name or portfolio link alone cannot establish ownership. Never post identity documents or private proofs in a pull request.

Maintainers inspect the HTML, script, instructions, external references, accessible controls, screenshot, permissions and attribution. They may return a version for correction or decline it with a reason. Push corrections to the same branch, refresh affected files and hashes, and request another review. Each changed version needs a fresh decision. Publication also requires the gallery’s own release review.

## Updates, reports and removal

To appeal a decision or request private ownership verification, ask a repository maintainer on the original pull request for a private follow-up. Give only the slug and the public pull request number. Wait until a maintainer establishes a private channel through an independently verified account before exchanging evidence. Request a second maintainer for a disputed decision. If the original account is unavailable, use the public issue route below with the same minimal information.

For an existing template, use its original directory and IDs. Submit a new release with a higher version, a summary of changes and updated hashes and screenshot. A change to the public name does not transfer ownership. Transfers require independent confirmation from the current owner and recipient. If you lose account access, ask maintainers to verify recovery before making changes.

Open a [GitHub issue](https://github.com/nutrient-io/nudocs-hub/issues/new) for a correction, attribution dispute or removal request. Give the public slug, version and requested outcome. Keep sensitive evidence private. For a security concern or exposed private content, follow [SECURITY.md](../SECURITY.md) privately. Removing a listing cannot recall copies already downloaded or erase Git history.
