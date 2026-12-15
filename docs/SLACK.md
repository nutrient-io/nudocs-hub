# Slack app: install and live check

This guide covers configuring the Slack app, setting secrets on your deployment, verifying link unfurls and two-way thread replies, and enrolling OIDC Slack user bindings.

## What the hub reads

| Variable | Secret | Where | Notes |
|---|---|---|---|
| `SLACK_TEAM_ID` | No | Deployment environment | The Slack workspace id, `T…`. Events from any other workspace are dropped. Required when either secret is set; on its own it changes nothing |
| `SLACK_SIGNING_SECRET` | Yes | Deployment secret | From the app's Basic Information page. Read only by `slackFromEnv` |
| `SLACK_BOT_TOKEN` | Yes | Deployment secret | The Bot User OAuth Token (`xoxb-…`) from OAuth & Permissions, after installing. Read only by `slackFromEnv` |
| `SLACK_UNFURL_MAX_MEMBERS` | No | Optional | Default 1000. Conversations with more members always get the restricted card |
| `SLACK_API_URL` | No | Tests only | Default `https://slack.com/api` |

Both secrets or neither: with one of them the hub refuses to start and names the missing one (never a value). With both, `/slack/events` exists; without, it answers 404.

## Order of steps

Install the app only after every Hub instance uses the `0000_init.sql` baseline, which includes `slack_post_claims`. While Slack is enabled, do not mix instances that use the claims table with older deployments that ignore it. Doing so can post a duplicate card for the same item and channel.

The app cannot verify its event URL until the hub answers it, and the hub answers only with the signing secret set. So:

1. **Deploy your Hub** with `SLACK_TEAM_ID` set to your workspace ID (`T…`) following [Self-Hosting Guide](./SELF-HOSTING.md). Until `SLACK_SIGNING_SECRET` and `SLACK_BOT_TOKEN` are set, Slack integration stays off.
2. **Customize and create the Slack app:** open <https://api.slack.com/apps> → **Create New App** → **From a manifest** → select your workspace → paste `docs/slack-app-manifest.yaml` and **replace both placeholders before creating the app**:
   - `features.unfurl_domains`: replace `hub.example.com` with your Hub's `APP_ORIGIN` host (for example, `hub.yourdomain.com`).
   - `settings.event_subscriptions.request_url`: replace `https://hub.example.com/slack/events` with `https://<your-hub-host>/slack/events` (matching `APP_ORIGIN`).
   If Slack refuses creation because the event URL does not answer yet, temporarily remove the `event_subscriptions` block, create the app, and re-add the URL and bot events in step 5.
3. **Install the app** to your Slack workspace (a workspace owner approves it if app approval is enabled).
4. **Set the deployment secrets** so secret values stay out of shell history and logs. For example, on Fly.io (`fly secrets import` reads `NAME=value` lines from stdin):

   ```bash
   fly secrets import -a <your-fly-app>
   ```

   Paste `SLACK_SIGNING_SECRET=…` and `SLACK_BOT_TOKEN=…`, then press Ctrl-D (or configure the equivalent secret env vars in Docker Compose / Kubernetes / your platform). Never print secret values in logs.
5. **Verify the event URL**: in the app's **Event Subscriptions** page, click **Retry** (or enter `https://<your-hub-host>/slack/events`). It turns green once the hub answers the signed challenge. Ensure bot events `link_shared`, `message.channels`, and `message.groups` are subscribed, and save.
6. **Check the logs** for one line per process, `hub: slack: workspace T…, unfurls for …`, and no line saying the signature was refused.

## Live check

Use a private channel whose members all belong to your organization (no guests, not shared with another organization), for example a test private channel with yourself, and an item you own. Invite the bot to the private channel (`/invite @NuDocs Hub` or your configured bot display name) before testing. Step 5a uses a public channel as well.

| # | Do | Expect | Audit row |
|---|---|---|---|
| 1 | Share an item with your organization, paste its link | Card with the title, kind, owner, version | `slack.unfurl` allowed |
| 2 | Paste the link of a private item nobody else in the channel was given | The restricted card | `slack.unfurl` denied, `audience_no_access` |
| 3 | Paste `https://<your-hub-host>/i/itm_00000000-0000-7000-8000-000000000000` | The same restricted card, word for word | denied, `not_found` |
| 4 | Item 1 again in a direct message with yourself, then in a group message | The card, when Slack delivers the event there | allowed |
| 5 | Mark item 1 confidential, paste again | The restricted card | denied, `data_class` |
| 5a | In a public channel you belong to, paste the link of a private item you own, then the link of item 1 as shared in step 1 | The restricted card for the private item, although everyone who joined can open it; the card with the title for item 1 | denied, `channel_public`; then allowed |

To verify posting and outbound comment notifications in the same channel (with the bot invited):

| # | Do | Expect | Audit row |
|---|---|---|---|
| 6 | `nhub publish <file> --share-org viewer --slack-channel <channel id> --json` (sends `share: {organisation: "viewer", slack_channel: "<channel id>"}`; or the HTTP API) | A message with the item's card in the channel; the answer says `posted: true` | `slack.post` allowed |
| 7 | Comment on it in the web app | Within a few seconds, a reply in the post's thread with your name and the comment's text | `slack.notify`, `with_text: true` |
| 8 | Delete that comment | The reply becomes "(comment deleted)" within a minute | `slack.redact` |
| 9 | Turn the item's link off, comment again | A reply with no text, only the link | `slack.notify`, `with_text: false` |

## Two-way Slack threads

The `0000_init.sql` baseline includes `slack_inbound_messages`. Verified human replies in Slack threads under tracked NuDocs Hub cards become Hub comments and wake agents using `nhub wait` or MCP `wait`.

1. **Slack app configuration:** under **OAuth & Permissions** add `channels:history` and `groups:history`, and under **Event Subscriptions → Subscribe to bot events** add `message.channels` and `message.groups` (included in `docs/slack-app-manifest.yaml`), then reinstall the app to the workspace.
2. **Access & safety rules:**
   - Top-level messages, bot/app messages, edits/deletes, and replies on non-Hub threads are dropped immediately before touching Slack's users API.
   - Replies are ingested only for live `working` items when the Slack author maps to a Hub user holding `commenter` rank or above (enforced under the item row lock). On `AUTH_MODE=oidc`, the sender MUST have an explicit verified `(org_id, slack_team_id, slack_user_id)` binding in `slack_user_bindings` (see below); on Cloudflare Access / dev deployments, email matching is allowed only when no conflicting OIDC or Slack binding exists. Unauthorized replies are dropped and audited as denied `slack.ingest` (zero reply text in audit details).
   - Follow-up replies in the same Slack thread group into one Hub thread (reopening it if resolved).
   - `slack_inbound_messages` guarantees DB-level retry idempotency (`UNIQUE (org_id, channel_id, message_ts)`) and prevents `SlackPosts` from echoing ingested replies back to the source Slack channel (while still mirroring to any second Slack channel where the same item was posted).

## OIDC deployments: Slack user bindings

On `AUTH_MODE=oidc` deployments (and on any deployment where an explicit binding is enrolled), corporate email addresses can be recycled after a user departs. The `0000_init.sql` baseline creates an initially empty `slack_user_bindings` table so a successor holding a predecessor's email in Slack can never inherit the predecessor's Hub identity, item grants, or private-channel unfurls.

On an `AUTH_MODE=oidc` deployment using this baseline, every channel with an unbound human member receives the restricted unfurl card and replies from unbound Slack users are declined until an authenticated organization administrator enrolls each verified pair:

1. **Verify both IDs out-of-band:** confirm the user's Slack member ID (`U...` from Slack profile → Copy member ID) and their immutable Hub user ID (`user_id` from Hub directory / `GET /api/people`).
2. **Enroll the binding as an authenticated org admin** (browser session cookie + `Origin` + `X-Hub-Request: 1`; agent tokens are refused):

   ```bash
   curl -fsS -X PUT "https://<your-hub>/api/org/slack-bindings" \
     -H "Cookie: __Host-ah_session_v2=<admin-session>" \
     -H "Origin: https://<your-hub>" \
     -H "X-Hub-Request: 1" \
     -H "Content-Type: application/json" \
     -d '{"user_id":"<hub-user-id>","slack_user_id":"<U...>"}'
   ```

   To remove a departed user's binding before re-enrolling a successor, call `DELETE https://<your-hub>/api/org/slack-bindings/<hub-user-id>`. Every enrollment and removal writes an audited `slack.user_bind` / `slack.user_unbind` event.
3. **Verify unfurls and two-way replies:**
   - **Unfurl check:** paste a `working` item link in a private channel whose members are all enrolled and hold `viewer`+ access and confirm the detailed card appears.
   - **Two-way reply check:** post a tracked native Hub card to that channel via `nhub slack-post <item-id> <channel-id>` (or the web UI's Slack post action), then post a thread reply under that Hub-posted card as an enrolled `commenter`+ user and confirm the Hub comment appears (replies under manually pasted link unfurls are intentionally ignored because only Hub-posted cards record a tracked `slack_posts` row).

### Distinguishing binding denials from item-grant denials in audit logs

| Audit action | `outcome` | `reason` | Meaning |
| --- | --- | --- | --- |
| `slack.ingest` | `denied` | `unbound_slack_user` | Slack user ID is not enrolled in `slack_user_bindings` (or email matches an OIDC/Slack-bound Hub user with a different Slack ID). Enroll via `PUT /api/org/slack-bindings`. |
| `slack.ingest` | `denied` | `no_access` / `insufficient_role` | Slack user resolved to a Hub user, but that Hub user lacks `commenter`+ access on the item. |
| `slack.unfurl` | `denied` | `audience_unverified` | One or more channel members lack an enrolled `slack_user_bindings` entry (on `AUTH_MODE=oidc`) or failed workspace/domain verification. |
| `slack.unfurl` | `denied` | `audience_no_access` | Every channel member was verified, but at least one resolved Hub user lacks `viewer`+ access on the item. |

## Replies the hub gave up on

A thread reply that Slack would not let the hub replace (S11, S12) may still show a deleted comment's text, and the hub does not try again. To list them, with `DATABASE_URL` set to the hub's database:

```bash
pnpm --filter @artifact-hub/core slack:given-up
```

Each line gives the time, the item, the Slack conversation id, the reply's `ts` and Slack's error code. It reads the audit rows only and changes nothing. Removing a reply is done by hand in Slack. Not run against production yet.

## Posts the hub could not confirm

Before it calls Slack, the hub claims the item and channel in `slack_post_claims` (review finding R4), so the same item is never posted twice to one channel: a second request is refused while the first is posting (`post_in_progress`), and after a post that Slack accepted (`already_posted`). When Slack does not answer (a timeout, a network error, a 5xx), or answers an error it may raise after acting (`internal_error`, `fatal_error` and the like), the card may be in the channel: the request is answered 504 `slack_unconfirmed` (in a publish, `slack.reason: "slack_unconfirmed"`), the claim becomes `unconfirmed`, and every later request for that item and channel is refused as `post_unconfirmed`. So is a claim still `posting` two minutes after it was taken (its process died, or stalled, between the claim and the record). Such a claim never runs out by itself.

A claim still `posting` and younger than two minutes is a post under way: leave it alone. The hub calls Slack only while its claim is younger than one minute, and the client gives Slack 15 seconds, so after two minutes no request can still be waiting for Slack on that claim. To list the claims that can be cleared, with `DATABASE_URL` set to the hub's database:

```sql
SELECT id, item_id, channel_id, state, created_at, claimed_by_user_id, claimed_by_agent_id
FROM slack_post_claims
WHERE state = 'unconfirmed' OR (state = 'posting' AND created_at < now() - interval '2 minutes')
ORDER BY created_at;
```

Look in the channel. If the card is there, leave the claim: comments do not reach that card's thread, and a new post would be a second card. If it is not, remove that claim by its `id`, and the item can be posted again:

```sql
DELETE FROM slack_post_claims
WHERE id = '<claim id>'
  AND (state = 'unconfirmed' OR (state = 'posting' AND created_at < now() - interval '2 minutes'));
```

It deletes nothing for a claim that is posted, or still under way. Not run against production. A hub without this change (during a rolling deploy) does not read the claims, so a post through it can still meet a post through a newer hub and make a second card, as before.

## Removing it

Uninstall the app in Slack, then remove `SLACK_SIGNING_SECRET` and `SLACK_BOT_TOKEN` from your deployment environment (for example, `fly secrets unset SLACK_SIGNING_SECRET SLACK_BOT_TOKEN -a <your-fly-app>`) and restart the Hub. Unfurls already posted stay in Slack.
