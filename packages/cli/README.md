# NuDocs Hub CLI

Use `nudocs-hub` or its short alias `nhub` to talk to your Hub over HTTP.

## Install

On macOS or Linux, run the installer for the pinned CLI release.

```sh
curl -q --proto '=https' --proto-redir '=https' -fsSL https://raw.githubusercontent.com/nutrient-io/nudocs-hub/v0.1.0/packages/cli/install.sh | NUDOCS_HUB_VERSION=0.1.0 sh
```

The installer selects a binary for your machine, verifies its SHA-256 checksum and installs `nudocs-hub` and the `nhub` alias in `~/.local/bin`. Follow the printed instructions if you need to add this directory to your PATH. Run `nhub --version` to check the installation.

### Manual download

Choose a `cli-v` release from [GitHub Releases](https://github.com/nutrient-io/nudocs-hub/releases) and download `SHA256SUMS` and the matching binary. Filenames follow `nudocs-hub-<linux|darwin|windows>-<amd64|arm64>`, with `.exe` on Windows. Use `darwin` for macOS and `amd64` for x86-64.

Compare the downloaded binary's SHA-256 digest with its entry in `SHA256SUMS`. On Linux or macOS, rename it to `nhub`, run `chmod +x nhub`, and put it in a directory on your PATH. On Windows, rename it to `nhub.exe` and place it on your PATH.

## Update

Install a newer `cli-v` release from GitHub Releases using the manual steps above, or run the matching installer with the newer version in both places. By default the CLI makes no update requests. Running `nhub self-update` without a release publisher prints the GitHub Releases link and exits with code 2.

If your organization operates a CLI release publisher, configure its endpoint explicitly.

```sh
export HUB_RELEASE_URL=https://hub.yourdomain.com/api/public/release-cli
nhub self-update
```

The CLI uses this endpoint independently of your login. It requires HTTPS except for loopback hosts. With a publisher configured, interactive commands can check for a newer version in the background once per day. A canceled check retries after 15 minutes. Set `HUB_AUTO_UPDATE=0` to disable these background checks. You can still run `nhub self-update` explicitly.

## Build and test

From the repository root, using the Go version in [go.mod](go.mod):

```sh
(cd packages/cli && CGO_ENABLED=0 go build -trimpath -o dist/nhub .)
packages/cli/dist/nhub --version
(cd packages/cli && go test ./...)
```

On Windows use `go build -o dist/nhub.exe .` from `packages/cli`. The client continues to use the config file created by earlier versions.

`pnpm test` also runs the CLI integration suite, which builds the Go executable and drives it against the hub over HTTP with a temporary Postgres database. For just this suite, run `pnpm --filter @artifact-hub/cli-integration test` with Postgres running and Python 3 available for the POSIX terminal tests.

To build all six cross-compiled binaries (`nudocs-hub-*` plus `hub-*` compatibility copies), checksums and notices locally (always written to `packages/cli/dist`):

```sh
bash packages/cli/build-release.sh <major.minor.patch>
```

`build-release.sh` accepts only the `<major.minor.patch>` version and writes binaries, notices and `SHA256SUMS` into `packages/cli/dist`; it does **not** create the Hub's `<version>/manifest.json` or `latest-v2.json` pointer. Publish the two targets separately, matching [`.github/workflows/cli-release.yml`](../../.github/workflows/cli-release.yml):

1. **GitHub Releases:** attach the binaries, `SHA256SUMS`, `LICENSE`, `NOTICE` and `THIRD-PARTY-NOTICES.txt` from `packages/cli/dist` to the `cli-v<major.minor.patch>` release (under `nutrient-io/nudocs-hub`, or your fork when overriding `NUDOCS_HUB_REPO`).
2. **Tigris release bucket (`/api/public/release-cli/`):** run the publisher script (which targets Tigris at `https://t3.storage.dev`, verifies `SHA256SUMS`, stages versioned assets under `builds/<version>/<build-id>`, commits `<version>/manifest.json`, and conditionally promotes `latest-v2.json`; see [Self-Hosting Guide](../../docs/SELF-HOSTING.md)):

```sh
CLI_RELEASE_BUCKET=<your-tigris-bucket> \
AWS_ACCESS_KEY_ID=<key> \
AWS_SECRET_ACCESS_KEY=<secret> \
  bash packages/cli/publish-release.sh <major.minor.patch> packages/cli/dist
```

## Logging in

Pass your Hub origin with `--url` or set `HUB_URL`. Choose the login command that matches your deployment.

```sh
nhub login --url http://hub.localhost:8080          # Local Docker quickstart
nhub login --url https://hub.yourdomain.com         # Self-hosted Hub
```

After login, run `nhub whoami` to check your account and scopes. Use `nhub logout` to remove saved credentials.

On OIDC and dev deployments with agent tokens enabled, headless terminals can pass `--device` to `nhub login`. On Cloudflare Access deployments, `--device` is not mounted; check your deployment's live setup guide (`https://hub.yourdomain.com/api/public/setup.md`) for supported sign-in flows.

Once sign-in succeeds, the CLI saves the verified Hub URL for subsequent API commands such as `nhub whoami` and `nhub publish`.

- The OAuth session is verified with `GET /api/cli/me` before anything is written; a refused sign-in writes nothing. On success the CLI prints the agent's name, scopes and the person it acts for, never the OAuth tokens. Every line the CLI prints passes through a filter that replaces any known OAuth secret with `[redacted]`.
- Use `nhub whoami --json` for the full identity response.
- The URL must be https; plain http is accepted only for loopback hosts (`localhost`, `*.localhost`, `127.0.0.1`, and `[::1]`). The same rule applies to `HUB_URL` and to the stored URL on every use.

Where the login is stored:

| OS      | File                                                                  |
| ------- | --------------------------------------------------------------------- |
| macOS   | `~/Library/Application Support/artifact-hub/config.json`              |
| Linux   | `$XDG_CONFIG_HOME/artifact-hub/config.json` (default `~/.config/...`) |
| Windows | `%APPDATA%\artifact-hub\config.json`                                  |

The config is written through a temporary file and rename. On Linux and macOS, login sets the directory to 0700 and the file to 0600. A stored file readable by others produces a warning.

## Commands

Run `nhub --help` for the full command and option list. Both `nhub publish` and `nhub update` accept `-m` as shorthand for `--message`.

`<item>` is an item ULID or an item URL (`.../i/<ULID>`).

| Command                                                                                                                                | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nhub publish <file> [--title T] [--kind K] [--message M] [--data-class C] [--share-with email[:role]]... [--share-org role] [--json]` | Kind from `.html/.htm/.pdf/.docx/.xlsx` unless `--kind`; title defaults to the file name without extension. Prints the item URL as the only stdout line (details on stderr), or the full JSON. `--slack-channel C...` also posts it to Slack (below)                                                                                                                                                                                                                                                                                               |
| `nhub update <item> <file> [--message M] [--json]`                                                                                     | Adds a version; prints the (unchanged) item URL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `nhub get <item> --markdown [--version <id>] [--no-wait] [--json]`                                                                     | The version's Markdown (default current) on stdout; auto-waits while `pending` unless `--no-wait` is passed; exit 1 with the reason (`still being built`, `failed`, `refused`, `unsupported`, `not_configured`) on stderr when unavailable                                                                                                                                                                                                                                                                                                         |
| `nhub get <item> [--json]`                                                                                                             | Metadata, comment thread counts and versions (`*` marks the current one)                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `nhub download <item> [--version V] [-o path \| --output path] [--force]`                                                              | Original bytes of the current (or given) version. Default path: the hub's suggested file name in the working directory. Refuses to overwrite without `--force`; `-o -` writes to stdout                                                                                                                                                                                                                                                                                                                                                            |
| `nhub list [--limit N] [--cursor C] [--json]`                                                                                          | Tab-separated `id kind role title url`, newest first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `nhub share <item> [--with email[:role]]... [--remove email]... [--org role\|off] [--json]`                                            | One `POST /api/items/:id/share`: all changes apply together or not at all. Role defaults to viewer                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `nhub slack-post <item> <channel> [--json]`                                                                                            | One `POST /api/items/:id/slack-posts {channel}`. stdout: `<item> posted to Slack channel <channel> (ts <ts>)`. A refusal is exit 1 with the hub's reason (`slack_post_refused`, HTTP 409)                                                                                                                                                                                                                                                                                                                                                          |
| `nhub comments <item> [--status open\|resolved\|all] [--thread T] [--limit N] [--cursor C] [--json]`                                   | The item's threads, oldest first: id, state, version (and `(outdated)`), the quote, then each comment `#number author, time:` and its body, and `reopened by <who>, <time>, no reply yet` when someone reopened it and nobody has replied since. A page holds at most 50 comments and about 40000 characters: a thread too large for it is cut to its oldest comments with `(N newer comments on the next page: see More)`, and the `More:` line on stderr goes on inside it. `--thread` reads one thread. stderr says when the token cannot write |
| `nhub comment <item> [--body B] [--quote Q] [--version V] [--json]`                                                                    | Starts a thread (body from `--body`, else piped stdin). stdout: the thread id                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `nhub reply <item> <thread> [--body B] [--json]`                                                                                       | Replies to a thread (body from `--body`, else piped stdin); a reply to a resolved thread reopens it, so reply first, then resolve. stdout: the thread id                                                                                                                                                                                                                                                                                                                                                                                           |
| `nhub resolve <item> <thread> [--seen N] [--json]`, `nhub reopen <item> <thread> [--json]`                                             | stdout: `<thread> resolved` or `<thread> open`. `--seen N`: the newest comment number you read; if someone else commented after it, nothing is resolved (exit 1, `thread_changed`). A reopen without a reply is feedback for others' `wait` until someone replies or resolves                                                                                                                                                                                                                                                                      |
| `nhub wait <item> [--since C] [--timeout 1-50] [--json]`                                                                               | One wait (default 30 s): prints the threads with feedback (as `nhub comments` does, `reopened by` lines included), or `No feedback within N s` on stderr; stderr ends with `Next: nhub wait <item> --since <wait_cursor>`. A hub older than release v7 sends no `wait_cursor`: the answer is printed, then the CLI says to update the hub and exits 1, with or without `--json`. Loops are the caller's own business.                                                                                                                              |

Slack: the channel is given by id (`C...` or `G...`), never by name. Both `publish --slack-channel` (sent as `share.slack_channel`) and `slack-post` need a token with the `share` scope, and the hub posts for the person the token acts for under the same audience and data-class rules as for that person (see [Slack setup & security rules](../../docs/SLACK.md) and [Architecture](../../docs/ARCHITECTURE.md)). On `publish`, a token without `share`, a malformed id or a hub without Slack refuses the whole publish (exit 1, nothing created); any other refusal leaves the item published, exit 0, with `Not posted to Slack channel ...`, the reason and the `nhub slack-post` line to retry on stderr (`slack` in `--json`). On a hub without Slack, `slack-post` answers 404.

## Environment and exit codes

| Variable          | Meaning                                                                      |
| ----------------- | ---------------------------------------------------------------------------- |
| `HUB_URL`         | Hub origin; must match the logged-in Hub origin when set                     |
| `HUB_RELEASE_URL` | Optional CLI publisher endpoint for `nhub self-update` and background checks |
| `HUB_AUTO_UPDATE` | Set to `0` to disable background checks                                      |

`<thread>` is a thread ULID. `nhub wait`'s own HTTP timeout is the wait plus 15 s (`WAIT_CLIENT_MARGIN_SECONDS`), so the client never gives up before the hub answers.

Exit codes: `0` ok (a wait that timed out included); `1` the hub refused (its `{"error":{"code","message"}}` printed as `hub: <message> (<code>, HTTP <status>)`) or another runtime error; `2` usage error.
