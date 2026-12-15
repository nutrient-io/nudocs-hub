# CLI interface

Use this reference for shell sessions using the standalone Go `nudocs-hub` executable (`nudocs-hub`; optional aliases `nhub` and `hub` are created only when those names are not already owned by another program).

## Setup


1. **Install via script (macOS / Linux):** run your Hub's `/api/public/install-hub.sh` installer (installs `$HOME/.local/bin/nudocs-hub`, preserving any unrelated `nhub` or `hub` binary unless `NUDOCS_HUB_REPLACE_ALIASES=1` is set):

   ```bash
   curl -q --proto '=https' --proto-redir '=https' -fsSL https://<your-hub>/api/public/install-hub.sh | bash
   ```

   **Or download a platform binary manually:** fetch the binary for your OS and CPU (`nudocs-hub-<linux|darwin|windows>-<amd64|arm64>` or `hub-<linux|darwin|windows>-<amd64|arm64>`, `.exe` on Windows) plus `SHA256SUMS` from your Hub's downloads page (`https://<your-hub>/api/public/release-cli/downloads`) or [GitHub Releases](https://github.com/nutrient-io/nudocs-hub/releases). Verify the SHA-256 checksum, then on Linux/macOS rename the binary to `nudocs-hub` and run `chmod +x` (on Windows rename it to `nudocs-hub.exe`), put it on your `PATH`, and check with `nudocs-hub --version`.
2. **Sign in:** run `nudocs-hub login --url https://<your-hub>` (or `"$HOME/.local/bin/nudocs-hub" login --url https://<your-hub>` in shells that have not reloaded `PATH` yet) for browser OAuth 2.1 + PKCE. The CLI stores the session with owner-only permissions (macOS `~/Library/Application Support/artifact-hub/config.json`, Linux `$XDG_CONFIG_HOME/artifact-hub/config.json`) and prints the agent name, scopes, and delegated user. On Cloudflare Access OAuth deployments, sessions refresh automatically when a refresh token is issued; on built-in OAuth broker deployments (`AUTH_MODE=oidc` or `dev`), access tokens expire after 24 hours (authorization-code grant only), so re-run `login` when expired.

On OIDC and dev deployments with agent tokens enabled, headless terminals can also use `nudocs-hub login --url https://<your-hub> --device` or `nudocs-hub login --url https://<your-hub> --token` (via `HUB_TOKEN` or stdin; never pass tokens as command arguments). On Cloudflare Access deployments, `--device` is not mounted; check your Hub's live setup guide (`https://<your-hub>/api/public/setup.md`) for supported flows. Follow the shared credential rules and keep tokens out of chat, logs, and command arguments.

## Commands

Every command reads the stored OAuth login (and requires `HUB_URL`, if set, to match the logged-in Hub origin). Human-readable details go to stderr; stdout carries the result (a URL, a table, or JSON with `--json`). Errors are the hub's own `{"error":{"code","message"}}`, printed as `hub: <message> (<code>, HTTP <status>)`.

## login / whoami / logout

```bash
nudocs-hub login                                     # OAuth sign-in
nudocs-hub whoami [--json]                           # verify the current session and show the acting identity
nudocs-hub logout                                    # removes the stored credentials
```

- Uses `https://hub.example.com` (plain http is accepted only for local hosts in testing).
- Verified with `GET /api/cli/me` before anything is written. A refused sign-in writes nothing.
- `nudocs-hub whoami` shows the Hub URL, agent name, delegated account and scopes. `--json` returns the Hub's identity response.
- Credentials are never accepted as an argument and never printed.

## publish

```bash
nudocs-hub publish <file> [--title T] [--kind html|pdf|docx|xlsx] [--message M]
                          [--data-class working|confidential]
                          [--share-with email[:role]]... [--share-org viewer|commenter|editor]
                          [--slack-channel C...|G...] [--capability NAME]... [--json]
```

- Kind from the extension unless `--kind` is given; title from the file name without its extension.
- `--share-with` and `--share-org` need a token with `share`. They are applied in the same transaction as the publish: if sharing is refused or invalid, no item is created.
- `--slack-channel` posts the item to that Slack channel once it is created; see slack-post for the rules. It needs a token with `share`; without it, or on a hub without Slack, nothing is created (exit 1). A post the hub refuses for any other reason leaves the item published: exit 0, and stderr says `Not posted to Slack channel ...` with the reason and the `nudocs-hub slack-post` line to retry.
- `--capability NAME` (repeatable, html only): a bridge capability the page declares (`state`, `files`, `viewer`, `ai`, `connector:<system>`). A bad name is the hub's 400 (exit 1). See the shared capability rules in SKILL.md.
- stdout: the item URL (one line). `--json`: `{item, version, url, share?, slack?}`; `slack` is `{posted: true, recorded: true, channel, ts}`, `{posted: true, recorded: false, ...}` (in Slack but not recorded by the hub: stderr says `Do not post it again.`, and nothing is to be retried), or `{posted: false, channel, reason, message}`. The item is published, with its URL on stdout, in every case.

## update

```bash
nudocs-hub update <item> <file> [--base-version ver_...] [--message M] [--capability NAME]... [--no-capabilities] [--json]
```

Adds the next version. The file must be the item's kind. `--base-version <ver_id>` (optional; recommended for DOCX revisions) checks that `<ver_id>` is still the item's current version and refuses with `stale_base` (HTTP 409, naming `current_version`) if another version landed first. See the shared DOCX conflict rules in SKILL.md for `edit_locked`, `edit_finalized` and `version_moved`. With `--json`, conflict errors print the `{error: {...}}` envelope to stdout in addition to the summary on stderr (exit 1). Without `--capability` the new version keeps the current version's capabilities; `--capability` (repeatable) replaces them; `--no-capabilities` declares none. Both together are a usage error (exit 2). stdout: the item URL (unchanged). `--json`: `{version, url}`.

## rename

```bash
hub rename <item> <title> [--json]
```

Renames an existing item (1–200 characters after trimming) without creating a new version or changing access or data class. Requires `publish` scope and editor or owner access. stdout: the item URL (unchanged). `--json`: `{item, url}`.

## get

```bash
nudocs-hub get <item> [--json]
```

Title, id, kind, url, your role, link mode, data class, comment threads (`N threads, M open`), and every version (number, id, time, size, message; `*` is current). `--json`: `{item, versions}`. Reading metadata is audited as `item.get`.

```bash
nudocs-hub get <item> --markdown [--version <id>] [--no-wait] [--json]
```

The version's Markdown rendition (default: the current version) on stdout, built by the hub on the first read. When a rendition is still `pending`, the CLI automatically waits and retries up to 60 seconds (pass `--no-wait` to return immediately on pending). Exit 1 with the reason on stderr when there is none: `still being built` (with `--no-wait`, or after the wait times out), `failed` (the hub does not try again before its retry time), `refused` (the item's data class is never sent to the rendition producer), `unsupported` (no Markdown for this kind) or `not_configured` (the hub has no producer); `nudocs-hub download` has the original in every case. Text longer than the inline limit (default 25 MiB) is cut on a character boundary, with a note on stderr. `--json`: `{item_id, rendition}`, the same `rendition` as MCP `get`, with the same exit status. A delivered rendition is audited as `item.open`.


## download

```bash
nudocs-hub download <item> [--version ver_...] [-o path | --output path | -o -] [--force]
```

- Default version: the current one. Default path: the file name the hub suggests, in the working directory.
- Refuses to overwrite an existing file unless `--force`. `-o -` writes the bytes to stdout.
- Audited as `item.download`.

## list

```bash
nudocs-hub list [--limit 1-100] [--cursor C] [--json]
```

Tab-separated `id kind role title url`, newest first. Items shared only as "anyone with the link" are not listed. If there are more, stderr says `More: nudocs-hub list --cursor ...`.

## share

```bash
nudocs-hub share <item> [--with email[:role]]... [--remove email]... [--org viewer|commenter|editor|off] [--json]
```

- Needs the owner's token with the `share` scope. All changes apply together or not at all.
- `--org <role>` turns on "anyone in the organisation with the link" with that role; `--org off` turns it off.
- stdout: the resulting link mode and the people with access. `--json`: `{changes, sharing}`.

## slack-post

```bash
nudocs-hub slack-post <item> <channel> [--json]
```

- Posts the item's card to a Slack channel, given by id (`C...` or `G...`, from the channel's details in Slack); names are not looked up. Everyone in the channel sees the title.
- Needs a token with the `share` scope. The post is made for the person the token acts for, under the same rules as a person: the NuDocs Hub app was invited to the channel, that person is a member of it, everyone in it can open the item (share it first; in a public channel, with `--org`), it is not shared outside the workspace, and the item is `working`. A second post of the item to the same channel is refused (`already_posted`; `post_in_progress` while another request is posting it; `post_unconfirmed` after a post Slack did not answer, which may be in the channel: look there, and do not try again). Comments on the item then appear as replies in the post's thread.
- stdout: `<item> posted to Slack channel <channel> (ts <ts>)`. `--json`: `{slack: {posted, recorded, channel, ts}}`; `recorded: false` (stderr: `Do not post it again.`) means Slack has the card and the hub could not record it, exit 0. A refusal is exit 1, `slack_post_refused` with the reason; Slack not answering is exit 1, `slack_unconfirmed` (HTTP 504: the card may be in the channel, and the hub will not post it there again); a hub without Slack answers `not_found`.

## Comments and waits

```bash
nudocs-hub comments <item> [--status open|resolved|all] [--thread <thread>] [--limit 1-100] [--cursor C] [--json]
nudocs-hub comment <item> [--body "text"] [--quote "passage"] [--version <version>] [--json]
nudocs-hub reply <item> <thread> [--body "text"] [--json]
printf '%s' "$TEXT" | nudocs-hub reply <item> <thread>
nudocs-hub resolve <item> <thread> --seen 3 [--json]
nudocs-hub reopen <item> <thread> [--json]
nudocs-hub wait <item> [--since <wait_cursor>] [--timeout 1-50] [--json]
```

Bodies come from `--body` or stdin (1–10000 characters); quotes are 1–1000. Quote the passage word for word as it appears in the artifact: the web viewer looks for those words and highlights them. Threads also return `anchor`, where the thread points in its version (a text passage, or for HTML an element point with an optional passage); `quote` is its passage. Comment/reply stdout is the thread id; JSON returns `{thread, comment}`. Resolve/reopen JSON returns `{thread}`. The Go CLI has no comment edit/delete command.

Comments stdout prints threads, quoted passages, `#number` comments and reopen events. JSON returns `{threads, next_cursor, role, can_comment, wait_cursor, activity}`. stderr's `More: nudocs-hub comments … --cursor C` continues the page. Thread fields `more_comments` and `omitted_comments` describe partial results.

Wait JSON returns `{feedback, omitted_threads, timed_out, wait_cursor}`. On timeout stdout is empty and exit status is 0. stderr's `Next: nudocs-hub wait … --since C` supplies the next wait cursor. Follow the shared feedback rules in SKILL.md, including full-thread reads, observed comment numbers and reply-before-resolve.

## Search, collections and sign-offs

```bash
nudocs-hub search "pipeline" --kind html --owner alice@nutrient.io --limit 20 --json
nudocs-hub collections list --json
nudocs-hub collections create "Planning" --description "Team plans" --json
nudocs-hub collections tag <item> --add <collection-id> --json
nudocs-hub approvals list <item> --version <version-id> --json
nudocs-hub approvals request <item> --reviewer alice@nutrient.io --version <version-id> --json
```

Search accepts `--data-class`, `--collection`, `--cursor`; it searches visible titles, owners, collection names and latest version messages. Collection tagging accepts repeatable `--add` and `--remove`. Approval requests require editor access and publish scope; the reviewer already needs access.

## Interactive data and capability declarations

```bash
nudocs-hub publish poll.html --capability state --message "Initial poll"
nudocs-hub update <item> poll.html --no-capabilities --message "Remove page bridge access"
nudocs-hub state list <item> --prefix poll --json
nudocs-hub state get <item> poll.count --json
nudocs-hub state set <item> poll.count '4' --if-version 3 --json
nudocs-hub state delete <item> poll.count --if-version 4 --json
nudocs-hub files list <item> --json
nudocs-hub files download <item> <file-id> -o attachment.csv
```

State list accepts `--limit` and `--cursor`; files list does too. `--if-version 0` requires an unset key. A mismatch returns `state_conflict`; read again before changing it. Files downloads refuse an existing destination without `--force`.

## Renditions

```bash
nudocs-hub get <item> --pdf -o snapshot.pdf
nudocs-hub get <item> --cover -o cover.png
```

PDF/cover reads support `--version`, `--force`, and `--no-wait` (default auto-waits up to 60 seconds while pending).

## CLI failures

Exit codes: `0` success (including wait timeout), `1` refusal or operational failure, `2` usage error. Errors print on stderr; `update --json` also emits the structured conflict envelope on stdout. Fix usage errors and follow the shared refusal/conflict rules; do not retry an unchanged refusal. `download` needs a new path or authorized `--force` when the destination exists. Non-local HTTP origins are refused; use HTTPS. Interactive commands check for CLI updates asynchronously (once every 24 hours after a completed check; 15-minute backoff if a short command exits before the check finishes) and print a one-line notice on stderr pointing to `hub self-update`; `HUB_AUTO_UPDATE=0` disables update checks.
