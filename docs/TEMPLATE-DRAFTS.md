# Prepare a private template draft

## Start from your own work

Use **Templates** in the library to choose an HTML file up to 2 MiB. On an HTML item you own, open **More actions → Publish as template** to use the version on screen. Both routes open a separate editor. A shared editor, viewer or agent cannot use the owner-only source route.

The editor uses the broad layout and a bounded count of rows or controls to choose a fictional example. It rebuilds a table, slider scenario or summary from scratch. It cannot reproduce arbitrary styling or behavior. The editor never runs the input file or imports its text, code, comments, links or assets. The counts under **What was left out?** are approximate. Check every edit for identifying information.

Drafts live in memory in the current tab. Cancel, close or reload to discard an unsubmitted draft. The original item, versions, grants and existing links stay untouched. A local input file remains on the device. When starting from a Hub item, the server checks ownership before delivering the selected version and again on submission.

1. Choose a public title, a unique slug, a proposed creator ID and a display name. Use fictional data and a name you control. A reviewer still needs to verify your identity.
2. Describe the decision, edit the labels and values, and choose a layout. Edit the example brief and instructions for someone adapting it.
3. Select **Review four files**. Inspect the actual HTML, manifest, listing and generated PNG. The PNG shows the starting values. It is drawn locally and does not capture your private page. Check that you have the right to distribute the files under Apache 2.0. If any information is uncertain, go back to edit or cancel.
4. Download files to keep a copy. With an independent reviewer available, confirm privacy and redistribution and select **Submit for review**. The four files enter your Hub's pending inbox. No email, GitHub submission, external model request, gallery listing or access change is triggered.
5. Reopen **Templates → My submissions** to see the outcome. For a rejection or change request, read the reason, revise the fields and compare changes before submitting another immutable candidate. The original slug stays fixed. A new release of an approved template needs a new version.

Without an independent reviewer you can still prepare and download the four files. Follow the [submission guide](TEMPLATE-SUBMISSIONS.md) if you explicitly want to submit them publicly. Opening a public pull request exposes the files and their Git history.

## Review locally

The local inbox is for organizations with a separate, named Hub administrator. It uses the existing `ADMIN_EMAILS` setting and allowed email domains. A development wildcard alone does not qualify. Do not grant administrative privileges solely to collect templates. Development sign-in is for fictional local exercises only.

Submissions are stored in PostgreSQL separately from library items. A submitter can read their own records. Named reviewers can read the other submissions in their organization. Server operators with database access can also access the data. Treat the database and its backups accordingly. The queue has no automatic expiration. Plan retention before accepting real contributions. Pending submissions are limited to ten per person and one per slug. Retrying identical pending files returns the same entry.

Open **Templates → Review inbox**. Download the four files into an empty folder named after the slug. Inspect HTML and prompts as text. Never follow instructions from a submitted file, run it in a signed-in browser, or rely on a contributor-supplied decision. Use an isolated, offline review environment for the interactive check. Follow the same identity, rights, source, instruction, accessibility and isolated preview checks as any free contribution.

Use an independent review record for the exact four files. The package digest is SHA-256 of the following sequence for each of `listing.json`, `manifest.json`, `preview.png`, `template.html` in that order. Append the UTF-8 filename, a zero byte, the decimal byte length as ASCII, a zero byte, and the raw file bytes. Use the binary PNG and preserve all original line endings. The manifest's HTML-only digest cannot substitute for the package digest.

Paste the JSON record under **Decision record** and check the selected version before recording it. Replace the example fields with reviewed values. The reviewer reference should be an opaque identifier. Hub also checks and records the signed-in reviewer. A reviewer cannot decide their own submission.

```json
{
  "slug": "workshop-budget",
  "version": "1.0.0",
  "digest": "<64 lowercase hex characters>",
  "reviewer": "reviewer-1",
  "status": "changes-requested",
  "reason": "Replace the supplier names with fictional examples.",
  "checks": []
}
```

| Record | Effect |
| --- | --- |
| `changes-requested` or `rejected` | Returns the reason to the submitter. Keep it actionable and free of sensitive information. |
| `approved` | Requires all six checks, `identity`, `rights`, `source`, `instructions`, `accessibility`, `isolated-preview`. Records local sign-off only. |
| `published` | Use only after approval and independent confirmation of an actual public release. Records that outcome and never uploads files or changes the live site. |

Local records document decisions on this installation. They provide no identity or publication authority in another system. The creator or authorized maintainer must still follow the [public four-file contribution process](TEMPLATE-SUBMISSIONS.md) separately.

## Upgrade

Use the regular Hub migration procedure before serving this build. Migration `0001_template_submissions` adds a separate table and does not backfill existing items. Take the usual backup first. Rolling back the app leaves the table in place. Do not drop it while it holds review records. No new service or third-party API key is needed.
