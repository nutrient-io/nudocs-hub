// Post-on-publish and outbound thread replies for Hub comments.
// See `docs/SLACK.md` and `docs/ARCHITECTURE.md` for audience rules and setup.
//
// A post goes only to a channel the bot was invited to, that the requesting person belongs to,
// and whose audience passes the unfurl rule: every human member is a verified organization member
// who can open the item, the channel is not shared outside, the item is `working`, and, in a
// public channel, the item is open to anyone at the organization. People may post; an agent only
// through a delegated token with the `share` scope. The post shows the same card as an unfurl.
// One card per item and channel: the pair is claimed in the database before Slack is called, and
// a claim whose outcome is not known is never posted over.
//
// Each new comment on a posted item becomes a reply in that post's thread, sent by `runOnce`: it
// claims a post under a lease, re-checks the audience, sends the comments past the post's cursor
// (plain text, at most 500 characters; no text when the audience no longer passes), records each
// reply and moves the cursor. A reply whose comment or item was deleted is replaced by
// "(comment deleted)". No transaction is held across a Slack call.
//
// A Slack failure that may pass (an outage, a rate limit, a refused token) leaves the cursor
// where it is, and the next run tries again. A refusal that cannot change is not retried: when the
// conversation is gone (archived, the bot removed, the post deleted) the comments waiting for it
// are passed over, and a single reply or replacement Slack will not take is passed over alone.
// Each is logged and audited as denied with Slack's error code.
//
// The lease has an owner. It is extended before every Slack call and released only by the worker
// that holds it; a worker that finds its post taken by another (it stalled for longer than the
// lease) stops at once. If it had already sent a reply the other worker sent too, the second
// message is in no row, so its text is taken out straight away: it could never be replaced later.

import {
  advanceSlackPost,
  auditSlack,
  authorizeSlackPostClaim,
  type ClaimedSlackPost,
  type CoreDeps,
  checkItemAudience,
  claimSlackPost,
  claimSlackPostChannel,
  clearSlackReplyRecoveryCursor,
  completeSlackReplyRedaction,
  type Db,
  deferSlackPostRedaction,
  describePrincipal,
  findSlackPost,
  findSlackUserIdForUser,
  findUnboundUserByEmailForSlack,
  findUserBySlackId,
  getItem,
  highestCommentNumber,
  knownSlackReplyTimestamps,
  markSlackPostClaimPosted,
  markSlackPostClaimUnconfirmed,
  markSlackReplyClaimUnconfirmed,
  type PendingSlackComment,
  type Principal,
  pendingSlackComments,
  pendingSlackReplyClaims,
  prepareSlackReplyDelivery,
  recordSlackPost,
  recordSlackReplyClaimMessageTs,
  recordSlackReplyRecoveryMiss,
  releaseSlackPost,
  releaseSlackPostClaim,
  releaseSlackReplyClaim,
  renewSlackPostLease,
  type ShareActorVerification,
  type SlackApi,
  SlackApiError,
  type SlackMessage,
  type SlackPostRow,
  saveSlackReplyRecoveryCursor,
  setSlackPostRedactionBackoff,
  slackOutcomeUnknown,
  slackPermanentRefusal,
  slackPostsNeedingDelivery,
  slackPostsNeedingRecovery,
  slackPostsNeedingRedaction,
  slackRecoveryRefusal,
  slackRepliesToRedact,
} from "@artifact-hub/core";
import { emailDomainAllowed } from "./auth.js";
import type { Config } from "./config.js";
import { HttpError, invalid } from "./errors.js";
import { activeOidcIssuer } from "./oidc.js";
import { detailsUnfurl, escapeMrkdwn, type SlackEvents } from "./slack.js";

/** A Slack conversation id the hub accepts: a channel (C…), a private channel (G…). */
export const SLACK_CHANNEL_ID = /^[CG][A-Z0-9]{2,30}$/;
/** Most characters of a comment copied into Slack. */
export const SLACK_COMMENT_MAX_CHARS = 500;
/** How long a worker holds a post while it sends. */
export const SLACK_POST_LEASE_MS = 60_000;
/** The sweep's interval: replies wait at most this long after a missed kick. */
export const SLACK_NOTIFY_INTERVAL_MS = 60_000;
/** Default backoff after a channel-specific `chat.update` redaction failure. */
const REDACT_RETRY_BACKOFF_MS = 30_000;

/** Slack message metadata `event_type` tagging outbound Hub comment replies for exact recovery. */
const SLACK_REPLY_METADATA_EVENT_TYPE = "artifact_hub_comment_reply";

/** Why a post was refused. None of these names a member of the channel. */
export type SlackPostRefusal =
  | "missing_scope:share"
  | "service_agent"
  | "not_in_slack"
  | "already_posted"
  | "post_in_progress"
  | "post_unconfirmed"
  | "bot_not_in_channel"
  | "not_a_member"
  | "channel_unreadable"
  | "audience_no_access"
  | "audience_unverified"
  | "audience_unknown"
  | "audience_too_large"
  | "channel_shared"
  | "channel_public"
  | "data_class";

const REFUSAL_MESSAGES: Record<SlackPostRefusal, string | ((brandName: string) => string)> = {
  "missing_scope:share": "an agent token needs the share scope to post to Slack",
  service_agent: "a service agent cannot post to Slack",
  not_in_slack: "your email was not found among the Slack workspace's members",
  already_posted: "this item was already posted in that channel",
  post_in_progress: "this item is being posted to that channel by another request; wait for its answer",
  post_unconfirmed:
    "an earlier post of this item to that channel did not finish, so its card may be in the channel; it is not posted again. If there is no card, ask the hub's operator to allow a new post",
  bot_not_in_channel: (brandName) => `invite the ${brandName} app to the channel first`,
  not_a_member: "you can only post to a channel you are a member of",
  channel_unreadable: "the channel could not be read",
  audience_no_access: "someone in the channel cannot open this item; share it with them first",
  audience_unverified: "the channel has members who are not verified organisation members in the workspace",
  audience_unknown: "the channel's members could not be checked",
  audience_too_large: "the channel has too many members",
  channel_shared: "the channel is shared outside the workspace",
  channel_public:
    "the channel is public, so anyone at the organisation can read it; share the item with anyone at the organisation first, or use a private channel",
  data_class: "only working items can be posted to Slack",
};

/** The answer when Slack did not answer the post (504 `slack_unconfirmed`). */
export const SLACK_UNCONFIRMED_MESSAGE =
  "Slack did not answer, so the card may be in the channel. The hub will not post this item to that channel again: look in the channel, and if there is no card, ask the hub's operator to allow a new post";

export class SlackPostRefused extends HttpError {
  constructor(
    readonly refusal: SlackPostRefusal,
    brandName = "NuDocs Hub",
  ) {
    const message = REFUSAL_MESSAGES[refusal];
    super(409, "slack_post_refused", typeof message === "string" ? message : message(brandName));
  }
}

type Log = { log: (line: string) => void; warn: (line: string) => void; error: (line: string) => void };

/** Another worker took the post while this one held it: this one must stop, and release nothing. */
class SlackPostLeaseLost extends Error {
  constructor(readonly postId: string) {
    super(`the lease on post ${postId} was taken by another worker`);
    this.name = "SlackPostLeaseLost";
  }
}

export interface SlackPostsOptions {
  config: Config;
  db: Db;
  /** For the access check of the requester (getItem). */
  deps: CoreDeps;
  api: SlackApi;
  events: SlackEvents;
  log?: Partial<Log>;
}

export interface SlackPostResult {
  posted: true;
  channel: string;
  ts: string;
  /**
   * False when Slack accepted the post and the hub could not record it afterwards: the card is in
   * the channel, but new comments are not sent to its thread. A second post of the item to the
   * channel is refused all the same (the claim records the card), and the caller must not try.
   */
  recorded: boolean;
}

export interface SlackPosts {
  /** Throws 400 for a malformed channel id, and refuses an agent without `share` before anything else. */
  precheck(principal: Principal, channel: string): void;
  /**
   * Posts the item into the channel, or throws SlackPostRefused (409) / HttpError (404, 503, and 504
   * `slack_unconfirmed` when Slack did not answer and may have taken it).
   * Nothing after Slack accepted the post throws: a failure to record it answers `recorded: false`.
   */
  post(
    principal: Principal,
    itemId: string,
    channel: string,
    actorVerification?: ShareActorVerification,
  ): Promise<SlackPostResult>;
  /** Sends pending thread replies and replacements once. Returns how many Slack calls it made. */
  runOnce(): Promise<{ replies: number; redactions: number }>;
  /** Asks for a run soon (after a comment was written or deleted). */
  kick(): void;
  /** Starts the sweep timer. */
  start(intervalMs?: number): void;
  /** Stops the timer and waits for a run in flight. */
  stop(): Promise<void>;
}

export const DELETED_REPLY: SlackMessage = {
  text: "(comment deleted)",
  blocks: [{ type: "context", elements: [{ type: "mrkdwn", text: "_(comment deleted)_" }] }],
};

export function withheldReplyMessage(url: string, brandName = "NuDocs Hub"): SlackMessage {
  return {
    text: "New comment",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `Comment text withheld. <${url}|Open it in ${escapeMrkdwn(brandName)}> to read it.`,
        },
      },
    ],
  };
}

export function replyMessage(
  url: string,
  comment: PendingSlackComment,
  withText: boolean,
  brandName = "NuDocs Hub",
): SlackMessage {
  const who = escapeMrkdwn(comment.authorName);
  const brand = escapeMrkdwn(brandName);
  if (!withText || comment.body === null) {
    return {
      text: `${who} commented`,
      blocks: [
        {
          type: "section",
          text: { type: "mrkdwn", text: `*${who}* commented. <${url}|Open it in ${brand}> to read it.` },
        },
      ],
    };
  }
  // Cut by code points, so a character outside the basic plane is never split in two.
  const chars = Array.from(comment.body);
  const body =
    chars.length > SLACK_COMMENT_MAX_CHARS
      ? `${chars.slice(0, SLACK_COMMENT_MAX_CHARS - 1).join("")}…`
      : comment.body;
  return {
    // The notification text carries no comment text.
    text: `${who} commented`,
    blocks: [
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: `*${who}* commented · <${url}|open in ${brand}>` }],
      },
      // plain_text, not mrkdwn: comment text is untrusted and never becomes a link or mention.
      { type: "section", text: { type: "plain_text", text: body, emoji: false } },
    ],
  };
}

export function createSlackPosts(opts: SlackPostsOptions): SlackPosts {
  const { config, db, api, events } = opts;
  const log: Log = {
    log: opts.log?.log ?? console.log,
    warn: opts.log?.warn ?? console.warn,
    error: opts.log?.error ?? console.error,
  };
  const itemUrl = (id: string) => `${config.appOrigin}/i/${id}`;
  const redact = (err: unknown) => api.redact(String((err as Error).message));

  function precheck(principal: Principal, channel: string): void {
    if (!SLACK_CHANNEL_ID.test(channel))
      throw invalid("slack_channel must be a Slack channel id such as C0123ABCD");
    if (principal.kind === "agent" && !principal.tokenScopes.includes("share")) {
      throw new SlackPostRefused("missing_scope:share", config.brandName);
    }
  }

  async function post(
    principal: Principal,
    itemId: string,
    channel: string,
    actorVerification?: ShareActorVerification,
  ): Promise<SlackPostResult> {
    const org = await events.orgId();
    const who = await describePrincipal(db, principal);
    const person = who.type === "user" ? who.user : who.actsFor;
    const actorUserId = person?.id ?? null;
    const actorAgentId = who.type === "agent" ? who.agent.id : null;
    const refuse = async (refusal: SlackPostRefusal): Promise<never> => {
      await auditSlack(db, {
        orgId: org,
        actorUserId,
        actorAgentId,
        action: "slack.post",
        itemId,
        outcome: "denied",
        reason: refusal,
        detail: { slack_channel: channel },
      });
      throw new SlackPostRefused(refusal, config.brandName);
    };
    if (who.type === "agent" && !who.scopes.includes("share")) return refuse("missing_scope:share");
    if (!person) return refuse("service_agent");
    // 404 for an item the caller cannot open, as everywhere (the denial is audited as item.get).
    const item = await getItem(opts.deps, principal, itemId);

    await events.directory.ensureSwept();
    const slackTeamId = config.slack?.teamId;
    let meId: string | null = null;
    let usedBoundSender = false;
    if (slackTeamId) {
      const boundSlackId = await findSlackUserIdForUser(db, org, slackTeamId, person.id);
      if (boundSlackId) {
        const slackMe = await events.directory.get(boundSlackId, { left: 1 });
        if (slackMe && events.nutrientEmail(slackMe) !== null) {
          meId = boundSlackId;
          usedBoundSender = true;
        }
      }
    }
    if (!meId && config.authMode !== "oidc") {
      // Never fall back to email if this Hub user has an OIDC binding or any Slack binding record
      // (active or unbound tombstone) in this workspace, or if the Slack member ID was revoked.
      const me = await events.directory.findByEmail(person.email);
      if (me && events.nutrientEmail(me) !== null) {
        const allowEmailFallback = slackTeamId
          ? (await findUnboundUserByEmailForSlack(db, org, slackTeamId, person.email, me.id))?.id ===
            person.id
          : true;
        if (allowEmailFallback) {
          // Reject email fallback when this Slack account is explicitly bound to a different Hub user.
          const boundOwner = slackTeamId ? await findUserBySlackId(db, org, slackTeamId, me.id) : null;
          if (!boundOwner || boundOwner.id === person.id) {
            meId = me.id;
          }
        }
      }
    }
    if (!meId) return refuse("not_in_slack");
    let members: string[];
    let bot: string;
    try {
      bot = await api.botUserId();
      members = (await api.conversationMembers(channel, config.slack?.unfurlMaxMembers ?? 1000)).members;
    } catch (err) {
      log.warn(`hub: slack: could not read channel ${channel} for a post: ${redact(err)}`);
      return refuse("channel_unreadable");
    }
    if (!members.includes(bot)) return refuse("bot_not_in_channel");
    if (!members.includes(meId)) return refuse("not_a_member");
    // Only once the caller is known to be in the channel (review of R4, finding 6): before, a
    // person who could open the item learnt whether it was posted to a private channel they are
    // not in, from already_posted against not_a_member.
    if (await findSlackPost(db, item.id, channel)) return refuse("already_posted");
    // The item is live, working, and everyone currently in the channel may see it; null check
    // with null refusal means the item was not found (404, as everywhere).
    // Resolves live Slack channel membership and visibility on EVERY call so the second check
    // after acquiring the post claim sees any member who joined while the claim waited.
    type ResolvedAudience = Extract<Awaited<ReturnType<typeof events.resolveAudience>>, { ok: true }>;
    const buildAudienceInput = (audience: ResolvedAudience) =>
      slackTeamId
        ? {
            orgId: org,
            itemId: item.id,
            slackMembers: {
              slackTeamId,
              requireBinding: config.authMode === "oidc",
              expectedOidcIssuer: activeOidcIssuer(config),
              members: audience.slackMembers,
              workspaceMembers: audience.workspaceMembers,
              isEmailAllowed: (e: string) => emailDomainAllowed(e, config.allowedEmailDomains),
              expectedSender: {
                userId: person.id,
                slackUserId: meId,
                requireExplicitBinding: usedBoundSender || config.authMode === "oidc",
              },
            },
          }
        : { orgId: org, itemId: item.id, emails: audience.emails };
    const audienceRefusal = (
      checked: Extract<Awaited<ReturnType<typeof checkItemAudience>>, { found: true }>,
      audience: ResolvedAudience,
    ): SlackPostRefusal | null =>
      checked.item.dataClass !== "working"
        ? "data_class"
        : checked.unverifiedMember
          ? "audience_unverified"
          : !checked.everyoneCanView
            ? "audience_no_access"
            : audience.public && !checked.openToOrganisation
              ? "channel_public"
              : null;
    const decide = async () => {
      const audience = await events.resolveAudience(channel, meId);
      if (!audience.ok) {
        return {
          check: null,
          audience: null,
          refusal: (audience.reason === "not_found"
            ? "audience_unknown"
            : audience.reason) as SlackPostRefusal,
        };
      }
      const check = await checkItemAudience(db, buildAudienceInput(audience));
      if (!check.found) return { check: null, audience, refusal: null };
      return { check, audience, refusal: audienceRefusal(check, audience) };
    };
    const first = await decide();
    if (first.refusal) return refuse(first.refusal);
    if (!first.check) throw new HttpError(404, "not_found", "item not found");

    const cursor = await highestCommentNumber(db, item.id);
    // The item and channel are claimed before Slack is called: a second request for them,
    // at the same time or later, is refused here instead of posting a second card. A claim whose
    // outcome is not known is never posted over (docs/SLACK.md says how an operator clears one).
    const claim = await claimSlackPostChannel(db, {
      orgId: org,
      itemId: item.id,
      channelId: channel,
      userId: person.id,
      agentId: actorAgentId,
    });
    if (!claim.claimed) {
      if (claim.state === "posted") return refuse("already_posted");
      return refuse(claim.state === "posting" && !claim.stale ? "post_in_progress" : "post_unconfirmed");
    }
    // Decided again with the claim held (review of R4, finding 5): resolves live Slack
    // membership/visibility outside any DB transaction, then atomically verifies actor
    // credentials, database-backed audience/grants, claim freshness, and final live-clock
    // bearer expiry in ONE single transaction right before `api.postMessage` is called.
    let check: Extract<Awaited<ReturnType<typeof checkItemAudience>>, { found: true }>;
    let verifiedAudience: ResolvedAudience;
    let card: ReturnType<typeof detailsUnfurl>;
    try {
      const resolved = await events.resolveAudience(channel, meId);
      if (!resolved.ok) {
        await releaseSlackPostClaim(db, claim.id).catch((e) =>
          log.error(
            `hub: slack: the claim on item ${item.id} in ${channel} was not given back after the second check refused the post; it blocks a new post until an operator clears it: ${redact(e)}`,
          ),
        );
        return refuse(
          (resolved.reason === "not_found" ? "audience_unknown" : resolved.reason) as SlackPostRefusal,
        );
      }
      const effectiveVerification: ShareActorVerification = actorVerification ?? {
        expectedOidcIssuer: activeOidcIssuer(config),
        isActorAllowed: (email) => emailDomainAllowed(email, config.allowedEmailDomains),
        ...(principal.kind === "agent" && principal.tokenId
          ? { requireAgentTokensEnabled: { defaults: config.features } }
          : {}),
      };
      const authz = await authorizeSlackPostClaim(db, {
        claimId: claim.id,
        principal,
        itemId: item.id,
        channelId: channel,
        audienceInput: buildAudienceInput(resolved),
        verification: effectiveVerification,
      });
      if (!authz.audienceCheck.found) {
        throw new HttpError(404, "not_found", "item not found");
      }
      const refusal = audienceRefusal(authz.audienceCheck, resolved);
      if (refusal) {
        await releaseSlackPostClaim(db, claim.id).catch((e) =>
          log.error(
            `hub: slack: the claim on item ${item.id} in ${channel} was not given back after the second check refused the post; it blocks a new post until an operator clears it: ${redact(e)}`,
          ),
        );
        return refuse(refusal);
      }
      if (!authz.fresh) {
        log.error(
          `hub: slack: the post of item ${item.id} to ${channel} was not sent: its claim is gone or too old`,
        );
        throw new HttpError(
          503,
          "slack_unavailable",
          "the hub took too long to post; nothing reached Slack; try again",
        );
      }
      check = authz.audienceCheck;
      verifiedAudience = resolved;
      card = detailsUnfurl(itemUrl(item.id), check.item);
    } catch (err) {
      await releaseSlackPostClaim(db, claim.id).catch((e) =>
        log.error(
          `hub: slack: the claim on item ${item.id} in ${channel} was not given back after a pre-delivery error; it blocks a new post until an operator clears it: ${redact(e)}`,
        ),
      );
      throw err;
    }
    let ts: string;
    try {
      ts = await api.postMessage(channel, { text: escapeMrkdwn(check.item.title), blocks: card.blocks });
    } catch (err) {
      log.error(`hub: slack: post failed: ${redact(err)}`);
      // A timeout, a network error, a 5xx, or an error Slack may raise after it acted
      // (`internal_error` and the like): unknown, not refused. Only an answer that establishes
      // Slack took nothing gives the claim back (slackOutcomeUnknown, in core's Slack client).
      if (slackOutcomeUnknown(err)) {
        // If this fails, the claim stays `posting`, which a repeat is refused on all the same.
        await markSlackPostClaimUnconfirmed(db, claim.id).catch((e) =>
          log.error(
            `hub: slack: the claim on item ${item.id} in ${channel} was not marked unconfirmed: ${redact(e)}`,
          ),
        );
        try {
          // Allowed: the audience passed and the card may be shown. No ts: none is known.
          await auditSlack(db, {
            orgId: org,
            actorUserId,
            actorAgentId,
            action: "slack.post",
            itemId: item.id,
            outcome: "allowed",
            detail: { slack_channel: channel, members: verifiedAudience.members, delivered: "unknown" },
          });
        } catch (e) {
          log.error(
            `hub: slack: the unconfirmed post of item ${item.id} to ${channel} was not audited: ${redact(e)}`,
          );
        }
        throw new HttpError(504, "slack_unconfirmed", SLACK_UNCONFIRMED_MESSAGE);
      }
      await releaseSlackPostClaim(db, claim.id).catch((e) =>
        log.error(
          `hub: slack: the claim on item ${item.id} in ${channel} was not given back after Slack refused the post; it blocks a new post until an operator clears it: ${redact(e)}`,
        ),
      );
      if (err instanceof SlackApiError && err.kind === "not_found") return refuse("bot_not_in_channel");
      throw new HttpError(503, "slack_unavailable", "Slack did not accept the post; try again");
    }
    // Slack has the card from here on: nothing below may make the caller believe it does not.
    let recorded = true;
    try {
      const row = await recordSlackPost(db, {
        orgId: org,
        itemId: item.id,
        channelId: channel,
        messageTs: ts,
        postedByUserId: person.id,
        postedByAgentId: actorAgentId,
        notifiedThrough: cursor,
        claimId: claim.id,
      });
      if (!row) {
        // Another post of the item to this channel was recorded first, by a hub without the claim
        // (a rolling deploy): replies go to that one, so this card is in the channel and not the
        // hub's record.
        recorded = false;
        log.warn(
          `hub: slack: item ${item.id} was posted to ${channel} twice at once; replies go to the first`,
        );
      }
    } catch (err) {
      // The insert may have committed and only its answer been lost: what the database holds
      // decides, by this post's ts. A failed lookup leaves it not recorded, as it may be.
      const held = await findSlackPost(db, item.id, channel).catch(() => null);
      recorded = held?.messageTs === ts;
      if (recorded) {
        log.warn(
          `hub: slack: the record of item ${item.id}'s post to ${channel} (ts ${ts}) answered an error and is in the database: ${redact(err)}`,
        );
      } else {
        log.error(
          `hub: slack: item ${item.id} was posted to ${channel} (ts ${ts}) but the post was not recorded: ${redact(err)}`,
        );
        // The claim says the card is there, so a repeat is refused as already posted. If this
        // fails too, the claim stays `posting` and a repeat is refused all the same.
        await markSlackPostClaimPosted(db, claim.id, ts).catch(() => {});
      }
    }
    try {
      await auditSlack(db, {
        orgId: org,
        actorUserId,
        actorAgentId,
        action: "slack.post",
        itemId: item.id,
        outcome: "allowed",
        detail: { slack_channel: channel, slack_ts: ts, members: verifiedAudience.members, recorded },
      });
    } catch (err) {
      log.error(
        `hub: slack: the post of item ${item.id} to ${channel} (ts ${ts}) was not audited: ${redact(err)}`,
      );
    }
    return { posted: true, channel, ts, recorded };
  }

  // ---- thread replies ----

  // `held.post` carries the lease; `hold` extends it and is called before every Slack call, so a
  // long run keeps its post, and a run that lost it sends nothing more.
  const buildPostAudienceInput = (
    post: Pick<SlackPostRow, "orgId" | "itemId">,
    aud: Awaited<ReturnType<SlackEvents["resolveAudience"]>>,
  ) => {
    const slackTeamId = config.slack?.teamId;
    return aud.ok && slackTeamId
      ? {
          orgId: post.orgId,
          itemId: post.itemId,
          slackMembers: {
            slackTeamId,
            requireBinding: config.authMode === "oidc",
            expectedOidcIssuer: activeOidcIssuer(config),
            members: aud.slackMembers,
            workspaceMembers: aud.workspaceMembers,
            isEmailAllowed: (e: string) => emailDomainAllowed(e, config.allowedEmailDomains),
          },
        }
      : { orgId: post.orgId, itemId: post.itemId, emails: aud.ok ? aud.emails : [] };
  };

  async function reconcileConfirmedClaims(
    post: ClaimedSlackPost,
    hold: () => Promise<void>,
    preloadedClaims?: Awaited<ReturnType<typeof pendingSlackReplyClaims>>,
    filter?: (claim: Awaited<ReturnType<typeof pendingSlackReplyClaims>>[number]) => boolean,
  ): Promise<boolean> {
    const claims = (preloadedClaims ?? (await pendingSlackReplyClaims(db, post.id))).filter(
      (claim) => Boolean(claim.messageTs) && (filter ? filter(claim) : true),
    );
    if (claims.length === 0) return false;
    for (const claim of claims) {
      const confirmedTs = claim.messageTs as string;
      let postSendAudience:
        | { input: ReturnType<typeof buildPostAudienceInput>; isPublic: boolean; forceRedact?: boolean }
        | undefined;
      // When the comment or item is ALREADY deleted in Postgres (`claim.isDeleted`), skip Slack
      // audience I/O (`conversations.info` / `conversations.members`) completely so a stalled
      // audience lookup can never delay redacting deleted comment text via `chat.update`!
      if (claim.withText && !claim.isDeleted) {
        await hold();
        const refreshedAudience = await events.resolveAudience(post.channelId, null);
        postSendAudience = refreshedAudience.ok
          ? {
              input: buildPostAudienceInput(post, refreshedAudience),
              isPublic: refreshedAudience.public,
            }
          : {
              input: { orgId: post.orgId, itemId: post.itemId, emails: [] },
              isPublic: true,
              forceRedact: true,
            };
      }
      await advanceSlackPost(
        db,
        post,
        claim.commentNumber,
        {
          commentId: claim.commentId,
          commentNumber: claim.commentNumber,
          messageTs: confirmedTs,
          withText: claim.withText,
        },
        postSendAudience,
      );
    }
    return true;
  }

  async function redactPost(held: { post: ClaimedSlackPost }): Promise<number> {
    const post = held.post;
    let redactions = 0;
    const hold = async () => {
      const renewed = await renewSlackPostLease(db, held.post, SLACK_POST_LEASE_MS);
      if (!renewed) throw new SlackPostLeaseLost(post.id);
      held.post = renewed;
    };
    const drainRedactions = async (): Promise<void> => {
      for (const r of await slackRepliesToRedact(db, post.id)) {
        let refused: string | null = null;
        await hold();
        try {
          await api.updateMessage(
            post.channelId,
            r.messageTs,
            r.duplicateOf !== null || r.audienceRevoked
              ? withheldReplyMessage(itemUrl(post.itemId), config.brandName)
              : DELETED_REPLY,
          );
        } catch (err) {
          const permanent = slackPermanentRefusal(err);
          if (!permanent) throw err;
          // The reply cannot be replaced, now or later (it was deleted in Slack, or the channel is
          // archived or gone). It is not asked for again; whatever Slack still holds, it holds.
          refused = permanent.code;
          log.error(
            `hub: slack: a reply of post ${post.id} could not be replaced and is given up: ${redact(err)}`,
          );
        }
        const completed = await completeSlackReplyRedaction(db, {
          id: r.id,
          isDuplicate: r.isDuplicate,
          audit: {
            orgId: post.orgId,
            action: "slack.redact",
            itemId: post.itemId,
            outcome: refused === null ? "allowed" : "denied",
            ...(refused === null ? {} : { reason: refused }),
            detail: {
              slack_channel: post.channelId,
              slack_ts: r.messageTs,
              ...(r.duplicateOf !== null
                ? { duplicate_of: r.duplicateOf, comment_number: r.commentNumber }
                : r.audienceRevoked
                  ? { comment_number: r.commentNumber, cause: "audience_revoked_in_flight" }
                  : {}),
            },
          },
        });
        if (completed && refused === null) redactions++;
      }
    };
    // 1. Reconcile confirmed-ts claims whose comment/item is ALREADY deleted in Postgres with ZERO
    //    Slack audience I/O, then drain ALL ready redactions via `chat.update` FIRST so neither
    //    existing redactions nor deleted-comment redactions ever wait on `conversations.info`.
    const pendingClaims = await pendingSlackReplyClaims(db, post.id);
    await reconcileConfirmedClaims(post, hold, pendingClaims, (c) => Boolean(c.isDeleted));
    await drainRedactions();
    // 2. Reconcile any remaining live confirmed-ts claims (which check post-send audience), and
    //    immediately drain any redactions newly queued by in-flight audience loss.
    if (await reconcileConfirmedClaims(post, hold, pendingClaims, (c) => !c.isDeleted)) {
      await drainRedactions();
    }
    return redactions;
  }

  async function work(
    held: { post: ClaimedSlackPost },
    sweepState?: {
      updatesRateLimited: boolean;
      repliesRateLimited: boolean;
      postsRateLimited: boolean;
    },
  ): Promise<{ replies: number; redactions: number }> {
    const post = held.post;
    const hold = async () => {
      const renewed = await renewSlackPostLease(db, held.post, SLACK_POST_LEASE_MS);
      if (!renewed) throw new SlackPostLeaseLost(post.id);
      held.post = renewed;
    };
    let replies = 0;
    let redactions = 0;
    const slackTeamId = config.slack?.teamId;
    const buildAudienceInput = (aud: Awaited<ReturnType<SlackEvents["resolveAudience"]>>) =>
      aud.ok && slackTeamId
        ? {
            orgId: post.orgId,
            itemId: post.itemId,
            slackMembers: {
              slackTeamId,
              requireBinding: config.authMode === "oidc",
              expectedOidcIssuer: activeOidcIssuer(config),
              members: aud.slackMembers,
              workspaceMembers: aud.workspaceMembers,
              isEmailAllowed: (e: string) => emailDomainAllowed(e, config.allowedEmailDomains),
            },
          }
        : { orgId: post.orgId, itemId: post.itemId, emails: aud.ok ? aud.emails : [] };

    let redactionDeferred = !held.post.redactionDue;
    const runRedactions = async () => {
      if (redactionDeferred || sweepState?.updatesRateLimited) return;
      for (const r of await slackRepliesToRedact(db, post.id)) {
        let refused: string | null = null;
        await hold();
        try {
          await api.updateMessage(
            post.channelId,
            r.messageTs,
            r.duplicateOf !== null || r.audienceRevoked
              ? withheldReplyMessage(itemUrl(post.itemId), config.brandName)
              : DELETED_REPLY,
          );
        } catch (err) {
          if (err instanceof SlackApiError && err.kind === "rate_limited") {
            if (sweepState) sweepState.updatesRateLimited = true;
            const retryMs =
              typeof err.retryAfterSeconds === "number" && Number.isFinite(err.retryAfterSeconds)
                ? Math.max(1_000, err.retryAfterSeconds * 1000)
                : REDACT_RETRY_BACKOFF_MS;
            await setSlackPostRedactionBackoff(db, held.post, retryMs);
            redactionDeferred = true;
            log.warn(
              `hub: slack: chat.update rate-limited while redacting post ${post.id}; deferring remaining redactions in this sweep`,
            );
            return;
          }
          const permanent = slackPermanentRefusal(err);
          if (!permanent) {
            // Back off failing redactions for this post without releasing its Phase 2 lease so
            // comment delivery and reply recovery on this post still make progress.
            log.error(`hub: slack: redactions for post ${post.id} failed: ${redact(err)}`);
            await setSlackPostRedactionBackoff(db, held.post, REDACT_RETRY_BACKOFF_MS);
            redactionDeferred = true;
            return;
          }
          // The reply cannot be replaced, now or later (it was deleted in Slack, or the channel is
          // archived or gone). It is not asked for again; whatever Slack still holds, it holds.
          refused = permanent.code;
          log.error(
            `hub: slack: a reply of post ${post.id} could not be replaced and is given up: ${redact(err)}`,
          );
        }
        const completed = await completeSlackReplyRedaction(db, {
          id: r.id,
          isDuplicate: r.isDuplicate,
          audit: {
            orgId: post.orgId,
            action: "slack.redact",
            itemId: post.itemId,
            outcome: refused === null ? "allowed" : "denied",
            ...(refused === null ? {} : { reason: refused }),
            detail: {
              slack_channel: post.channelId,
              slack_ts: r.messageTs,
              ...(r.duplicateOf !== null
                ? { duplicate_of: r.duplicateOf, comment_number: r.commentNumber }
                : r.audienceRevoked
                  ? { comment_number: r.commentNumber, cause: "audience_revoked_in_flight" }
                  : {}),
            },
          },
        });
        if (completed && refused === null) redactions++;
      }
    };

    // Always process known-timestamp redactions FIRST when redaction is due (not backed off) so a
    // `conversations.replies` failure can never block healthy redactions, while a backed-off
    // redaction never blocks Phase 2 delivery or claim recovery on the same post.
    await runRedactions();

    // Reconcile uncertain reply sends (`slack_reply_claims` in `sending` or bounded `unconfirmed`
    // state). Claims that ALREADY captured Slack's confirmed `message_ts` (persisted immediately
    // after `chat.postMessage` returned, before post-send audience verification) are reconciled
    // directly WITHOUT calling `conversations.replies`, so a restart during verification never
    // loses redaction even if thread history is unavailable or rate-limited.
    const allPendingClaims = await pendingSlackReplyClaims(db, post.id);
    if (await reconcileConfirmedClaims(post, hold, allPendingClaims)) {
      await runRedactions();
    }

    const claimsToReconcile = sweepState?.repliesRateLimited
      ? []
      : allPendingClaims.filter((claim) => !claim.messageTs);
    if (claimsToReconcile.length > 0) {
      if (!api.conversationReplies) {
        for (const claim of claimsToReconcile) {
          const marked = await markSlackReplyClaimUnconfirmed(db, {
            claimId: claim.id,
            post: held.post,
            leaseMs: SLACK_POST_LEASE_MS,
            through: claim.commentNumber,
            expected: {
              state: claim.state,
              recoveryAttempts: claim.recoveryAttempts,
              recoveryCursor: claim.recoveryCursor,
            },
            terminalFailure: true,
            repairable: false,
            audit: {
              orgId: post.orgId,
              action: "slack.notify",
              itemId: post.itemId,
              outcome: "denied",
              reason: "reply_unconfirmed",
              detail: {
                slack_channel: post.channelId,
                comment_number: claim.commentNumber,
                recovery: "conversation_replies_unsupported",
              },
            },
          });
          if (marked.status === "lease_lost") throw new SlackPostLeaseLost(post.id);
          held.post = marked.post;
        }
      } else {
        // Bound `conversations.replies` conservatively by each claim's durable `createdAt` minus a
        // 60-second clock-skew margin (and resume from any persisted `recoveryCursor`) so long
        // threads never exhaust the recovery budget re-scanning ancient history.
        const oldestForClaim = (createdAt: Date): string =>
          `${Math.max(0, Math.floor(createdAt.getTime() / 1000) - 60)}.000000`;
        let botId = "";
        let recoveredAny = false;
        const knownTs = await knownSlackReplyTimestamps(db, post.id);
        const groups = new Map<
          string,
          { oldest: string; cursor: string | null; claims: typeof claimsToReconcile }
        >();
        for (const claim of claimsToReconcile) {
          const cursor = claim.recoveryCursor ?? null;
          const oldest = oldestForClaim(claim.createdAt);
          const groupKey = cursor === null ? "fresh" : `cursor:${cursor}`;
          const existing = groups.get(groupKey);
          if (!existing) {
            groups.set(groupKey, { oldest, cursor, claims: [claim] });
          } else {
            if (Number(oldest) < Number(existing.oldest)) existing.oldest = oldest;
            existing.claims.push(claim);
          }
        }
        const conversationReplies = api.conversationReplies.bind(api);
        const fetchThread = async (
          oldest: string,
          cursor: string | null,
        ): Promise<Awaited<ReturnType<NonNullable<SlackApi["conversationReplies"]>>>> => {
          if (!botId) {
            const [resolvedBotId, resolvedThread] = await Promise.all([
              api.botUserId(),
              conversationReplies(post.channelId, post.messageTs, {
                oldest,
                ...(cursor ? { cursor } : {}),
                onPage: hold,
              }),
            ]);
            botId = resolvedBotId;
            return resolvedThread;
          }
          return conversationReplies(post.channelId, post.messageTs, {
            oldest,
            ...(cursor ? { cursor } : {}),
            onPage: hold,
          });
        };
        for (const group of groups.values()) {
          await hold();
          let thread: Awaited<ReturnType<NonNullable<SlackApi["conversationReplies"]>>> | null = null;
          try {
            thread = await fetchThread(group.oldest, group.cursor);
          } catch (initialErr) {
            let err: unknown = initialErr;
            if (err instanceof SlackPostLeaseLost) throw err;
            // If Slack expired/rejected a stored pagination cursor (`invalid_cursor`), clear the
            // stored cursor on these claims and immediately restart from `group.oldest` without
            // charging a recovery miss so an expired cursor can never stall delivery or redaction.
            if (
              group.cursor !== null &&
              err instanceof SlackApiError &&
              err.code?.split(/\s/)[0] === "invalid_cursor"
            ) {
              for (const claim of group.claims) {
                const cleared = await clearSlackReplyRecoveryCursor(db, {
                  post: held.post,
                  leaseMs: SLACK_POST_LEASE_MS,
                  claimId: claim.id,
                  expected: {
                    state: claim.state,
                    recoveryAttempts: claim.recoveryAttempts,
                    recoveryCursor: claim.recoveryCursor,
                  },
                });
                if (cleared.status === "lease_lost") throw new SlackPostLeaseLost(post.id);
                held.post = cleared.post;
                if (cleared.status === "updated") {
                  claim.recoveryCursor = null;
                  claim.recoveryStartedAfterDeletion = false;
                }
              }
              try {
                await hold();
                thread = await fetchThread(group.oldest, null);
              } catch (retryErr) {
                if (retryErr instanceof SlackPostLeaseLost) throw retryErr;
                err = retryErr;
              }
            }
            if (!thread) {
              const refusal = slackRecoveryRefusal(err);
              if (refusal) {
                for (const claim of group.claims) {
                  // A paginated continuation (`recoveryCursor !== null`) uses the persisted start
                  // state captured when page 1 began, so a scan that started while live never
                  // consumes `deletion_retry_done` if the comment is deleted between sweeps.
                  const scanStartedAfterDeletion =
                    claim.recoveryCursor !== null
                      ? Boolean(claim.recoveryStartedAfterDeletion)
                      : Boolean(claim.isDeleted);
                  const marked = await markSlackReplyClaimUnconfirmed(db, {
                    claimId: claim.id,
                    post: held.post,
                    leaseMs: SLACK_POST_LEASE_MS,
                    through: claim.commentNumber,
                    expected: {
                      state: claim.state,
                      recoveryAttempts: claim.recoveryAttempts,
                      recoveryCursor: claim.recoveryCursor,
                    },
                    terminalFailure: true,
                    repairable: refusal.repairable,
                    startedAfterDeletion: scanStartedAfterDeletion,
                    audit: {
                      orgId: post.orgId,
                      action: "slack.notify",
                      itemId: post.itemId,
                      outcome: "denied",
                      reason: refusal.code,
                      detail: {
                        slack_channel: post.channelId,
                        comment_number: claim.commentNumber,
                        recovery: "conversation_replies_refused",
                      },
                    },
                  });
                  if (marked.status === "lease_lost") throw new SlackPostLeaseLost(post.id);
                  held.post = marked.post;
                }
                continue;
              }
              if (err instanceof SlackApiError && err.kind === "rate_limited") {
                if (sweepState) sweepState.repliesRateLimited = true;
                log.warn(
                  `hub: slack: conversations.replies rate-limited while reconciling post ${post.id}; deferring remaining recovery in this sweep`,
                );
                break;
              }
              if (group.claims.some((c) => c.state === "sending")) {
                throw err;
              }
              log.error(
                `hub: slack: transient error reconciling unconfirmed replies for post ${post.id}: ${redact(err)}`,
              );
              continue;
            }
          }
          if (!thread) continue;
          if (thread.rateLimited && sweepState) {
            sweepState.repliesRateLimited = true;
          }
          for (const claim of group.claims) {
            const recovered = thread.messages.find(
              (m) =>
                m.ts !== post.messageTs &&
                m.user === botId &&
                !knownTs.has(m.ts) &&
                m.metadata?.eventType === SLACK_REPLY_METADATA_EVENT_TYPE &&
                m.metadata.eventPayload.claim_id === claim.id &&
                m.metadata.eventPayload.comment_id === claim.commentId,
            );
            if (recovered) {
              knownTs.add(recovered.ts);
              let postSendAudience:
                | { input: ReturnType<typeof buildAudienceInput>; isPublic: boolean; forceRedact?: boolean }
                | undefined;
              if (claim.withText) {
                await hold();
                const refreshed = await events.resolveAudience(post.channelId, null);
                postSendAudience = refreshed.ok
                  ? { input: buildAudienceInput(refreshed), isPublic: refreshed.public }
                  : { input: buildAudienceInput(refreshed), isPublic: true, forceRedact: true };
              }
              await hold();
              await advanceSlackPost(
                db,
                post,
                claim.commentNumber,
                {
                  commentId: claim.commentId,
                  commentNumber: claim.commentNumber,
                  messageTs: recovered.ts,
                  withText: claim.withText,
                },
                postSendAudience,
              );
              replies++;
              recoveredAny = true;
              await auditSlack(db, {
                orgId: post.orgId,
                action: "slack.notify",
                itemId: post.itemId,
                outcome: "allowed",
                detail: {
                  slack_channel: post.channelId,
                  comment_number: claim.commentNumber,
                  with_text: claim.withText,
                  recovered: true,
                },
              });
            } else if (!thread.complete && thread.nextCursor) {
              // The bounded per-sweep scan (or a page-2+ 429) did not cover the entire window yet:
              // persist the next page cursor AND the scan's start deletion state under our post
              // lease WITHOUT consuming a miss attempt.
              const scanStartedAfterDeletion =
                claim.recoveryCursor !== null
                  ? Boolean(claim.recoveryStartedAfterDeletion)
                  : Boolean(claim.isDeleted);
              const saved = await saveSlackReplyRecoveryCursor(db, {
                post: held.post,
                leaseMs: SLACK_POST_LEASE_MS,
                claimId: claim.id,
                cursor: thread.nextCursor,
                startedAfterDeletion: scanStartedAfterDeletion,
                expected: {
                  state: claim.state,
                  recoveryAttempts: claim.recoveryAttempts,
                  recoveryCursor: claim.recoveryCursor,
                },
              });
              if (saved.status === "lease_lost") throw new SlackPostLeaseLost(post.id);
              held.post = saved.post;
            } else if (claim.state === "sending") {
              // Never release an unknown-outcome claim for resend even when `thread.complete` is
              // true: Slack may finish committing the original request after this snapshot. Keep
              // the claim in `unconfirmed` for bounded reconciliation sweeps instead.
              const marked = await markSlackReplyClaimUnconfirmed(db, {
                claimId: claim.id,
                post: held.post,
                leaseMs: SLACK_POST_LEASE_MS,
                through: claim.commentNumber,
                expected: {
                  state: claim.state,
                  recoveryAttempts: claim.recoveryAttempts,
                  recoveryCursor: claim.recoveryCursor,
                },
                audit: {
                  orgId: post.orgId,
                  action: "slack.notify",
                  itemId: post.itemId,
                  outcome: "denied",
                  reason: "reply_unconfirmed",
                  detail: {
                    slack_channel: post.channelId,
                    comment_number: claim.commentNumber,
                    recovery: thread.complete ? "absent_after_unknown_outcome" : "thread_truncated",
                  },
                },
              });
              if (marked.status === "lease_lost") throw new SlackPostLeaseLost(post.id);
              held.post = marked.post;
            } else {
              const scanStartedAfterDeletion =
                claim.recoveryCursor !== null
                  ? Boolean(claim.recoveryStartedAfterDeletion)
                  : Boolean(claim.isDeleted);
              const missed = await recordSlackReplyRecoveryMiss(db, {
                post: held.post,
                leaseMs: SLACK_POST_LEASE_MS,
                claimId: claim.id,
                startedAfterDeletion: scanStartedAfterDeletion,
                expected: {
                  state: claim.state,
                  recoveryAttempts: claim.recoveryAttempts,
                  recoveryCursor: claim.recoveryCursor,
                },
              });
              if (missed.status === "lease_lost") throw new SlackPostLeaseLost(post.id);
              held.post = missed.post;
            }
          }
          if (thread.rateLimited) break;
        }
        if (recoveredAny) {
          await runRedactions();
        }
      }
    }
    if (sweepState?.postsRateLimited) return { replies, redactions };
    // Reload the post cursor in case claim recovery advanced `notified_through` above.
    const latestPost = (await findSlackPost(db, post.itemId, post.channelId)) ?? post;
    const pending = await pendingSlackComments(db, latestPost);
    if (pending.length === 0) return { replies, redactions };
    // Comments deleted before send or ingested from this exact Slack thread need no Slack call:
    // advance the cursor cleanly without burning a Slack audience lookup (W2.4 anti-echo).
    if (pending.every((c) => c.body === null || c.fromThisPost)) {
      await advanceSlackPost(db, post, (pending.at(-1) as PendingSlackComment).number);
      return { replies, redactions };
    }
    // Revalidate live Slack channel membership/visibility outside any DB transaction, then
    // atomically renew the post lease, re-check DB-backed grants/bindings under `items FOR SHARE`,
    // and read the live comment body in ONE single transaction right before `api.postMessage`.
    for (const c of pending) {
      if (c.body === null || c.fromThisPost) {
        await advanceSlackPost(db, post, c.number); // deleted before send, or came from this thread
        continue;
      }
      await hold();
      const audience = await events.resolveAudience(post.channelId, null);
      const replyAudienceInput = buildAudienceInput(audience);
      const prepared = await prepareSlackReplyDelivery(db, {
        post: held.post,
        commentId: c.id,
        commentNumber: c.number,
        leaseMs: SLACK_POST_LEASE_MS,
        audienceInput: replyAudienceInput,
        audienceOk: audience.ok,
        audiencePublic: audience.ok && audience.public,
        audienceErrorReason: audience.ok ? null : audience.reason,
      });
      if (prepared.status === "lease_lost") {
        throw new SlackPostLeaseLost(post.id);
      }
      if (prepared.status === "item_deleted") {
        // The item was deleted: nothing more goes into its thread.
        await advanceSlackPost(db, post, (pending.at(-1) as PendingSlackComment).number);
        return { replies, redactions };
      }
      held.post = prepared.post;
      if (prepared.status === "skip") {
        await advanceSlackPost(db, post, c.number);
        continue;
      }
      if (prepared.status === "already_delivered") {
        continue;
      }
      if (prepared.status === "existing") {
        if (prepared.claim.state !== "sending") {
          await advanceSlackPost(db, post, c.number);
          continue;
        }
        throw new SlackPostLeaseLost(post.id);
      }
      const freshComment = prepared.comment;
      const withText = prepared.withText;
      const withheldReason = prepared.withheldReason;
      const claimId = prepared.claimId;
      let ts: string;
      try {
        ts = await api.postMessage(
          post.channelId,
          {
            ...replyMessage(itemUrl(post.itemId), freshComment, withText, config.brandName),
            metadata: {
              eventType: SLACK_REPLY_METADATA_EVENT_TYPE,
              eventPayload: { claim_id: claimId, comment_id: c.id },
            },
          },
          post.messageTs,
        );
      } catch (err) {
        if (!slackOutcomeUnknown(err)) {
          await releaseSlackReplyClaim(db, claimId).catch(() => {});
        }
        const permanent = slackPermanentRefusal(err);
        if (!permanent) throw err;
        // Trying again cannot help. Pass over this comment, or, when the conversation itself is
        // gone, every comment written so far: none of them can be delivered, and leaving the
        // cursor would ask Slack again on every run for ever.
        const through =
          permanent.scope === "conversation"
            ? Math.max(c.number, await highestCommentNumber(db, post.itemId))
            : c.number;
        await advanceSlackPost(db, post, through);
        log.error(
          `hub: slack: thread replies for post ${post.id} given up through comment ${through}: ${redact(err)}`,
        );
        await auditSlack(db, {
          orgId: post.orgId,
          action: "slack.notify",
          itemId: post.itemId,
          outcome: "denied",
          reason: permanent.code,
          detail: { slack_channel: post.channelId, comment_number: c.number, skipped_through: through },
        });
        if (permanent.scope === "conversation") break;
        continue;
      }
      // Durably persist Slack's confirmed `message_ts` on the `sending` claim BEFORE awaiting the
      // follow-up audience lookup so a crash/restart during post-send verification still knows the
      // exact message timestamp to record/redact without needing `conversations.replies`.
      if (withText) {
        await recordSlackReplyClaimMessageTs(db, claimId, ts);
      }
      // Refresh live Slack channel membership/visibility after `api.postMessage` returns so a
      // member added to a private channel while delivery was in flight triggers redaction too.
      let postSendAudience:
        | { input: ReturnType<typeof buildAudienceInput>; isPublic: boolean; forceRedact?: boolean }
        | undefined;
      if (withText) {
        const refreshedAudience = await events.resolveAudience(post.channelId, null);
        postSendAudience = refreshedAudience.ok
          ? { input: buildAudienceInput(refreshedAudience), isPublic: refreshedAudience.public }
          : { input: replyAudienceInput, isPublic: true, forceRedact: true };
      }
      const { duplicateOf, recordedId, audienceLost } = await advanceSlackPost(
        db,
        post,
        c.number,
        {
          commentId: c.id,
          commentNumber: c.number,
          messageTs: ts,
          withText,
        },
        postSendAudience,
      );
      if (duplicateOf !== null) {
        // Another worker took the post while this reply was on its way and sent the same comment.
        // `advanceSlackPost` durably persisted a redaction request row for this duplicate `ts`; try
        // taking the text out right away and stop (any transient Slack error will be retried by the
        // sweep on the next run).
        await withdrawDuplicate(post, c, ts, duplicateOf, withText, recordedId);
        throw new SlackPostLeaseLost(post.id);
      }
      let leaseLostErr: SlackPostLeaseLost | null = null;
      if (withText && audienceLost && !redactionDeferred && !sweepState?.updatesRateLimited) {
        // A grant, channel membership, or item visibility change committed while `api.postMessage`
        // was in flight. `advanceSlackPost` already persisted `redact_requested_at` atomically in
        // the recording transaction, so a crash or transient Slack error (e.g. 429 or 5xx) will be
        // retried by the sweep after backoff while Phase 2 continues delivering later comments.
        let refused: string | null = null;
        let deferredByError = false;
        try {
          await hold();
          await api.updateMessage(
            post.channelId,
            ts,
            replyMessage(itemUrl(post.itemId), freshComment, false, config.brandName),
          );
        } catch (err) {
          if (err instanceof SlackPostLeaseLost) {
            leaseLostErr = err;
          } else if (err instanceof SlackApiError && err.kind === "rate_limited") {
            // Honor per-method rate-limit isolation and persist `Retry-After` onto the post's
            // redaction backoff while keeping the Phase 2 lease to continue comment delivery.
            deferredByError = true;
            if (sweepState) sweepState.updatesRateLimited = true;
            const retryMs =
              typeof err.retryAfterSeconds === "number" && Number.isFinite(err.retryAfterSeconds)
                ? Math.max(1_000, err.retryAfterSeconds * 1000)
                : REDACT_RETRY_BACKOFF_MS;
            await setSlackPostRedactionBackoff(db, held.post, retryMs);
            redactionDeferred = true;
            log.warn(
              `hub: slack: audience revoked during send of comment ${c.number} on post ${post.id}; chat.update rate-limited, deferring redaction to next sweep`,
            );
          } else {
            const permanent = slackPermanentRefusal(err);
            if (!permanent) {
              deferredByError = true;
              await setSlackPostRedactionBackoff(db, held.post, REDACT_RETRY_BACKOFF_MS);
              redactionDeferred = true;
              log.error(
                `hub: slack: audience revoked during send of comment ${c.number} on post ${post.id}; transient error stripping text, deferring redaction while continuing delivery: ${redact(err)}`,
              );
            } else {
              refused = permanent.code;
              log.error(
                `hub: slack: audience revoked during send of comment ${c.number} on post ${post.id}; could not strip text and is given up: ${redact(err)}`,
              );
            }
          }
        }
        if (leaseLostErr === null && !deferredByError) {
          const completed = await completeSlackReplyRedaction(db, {
            id: recordedId,
            isDuplicate: false,
            audit: {
              orgId: post.orgId,
              action: "slack.redact",
              itemId: post.itemId,
              outcome: refused === null ? "allowed" : "denied",
              ...(refused === null ? {} : { reason: refused }),
              detail: {
                slack_channel: post.channelId,
                slack_ts: ts,
                comment_number: c.number,
                cause: "audience_revoked_in_flight",
              },
            },
          });
          if (completed && refused === null) redactions++;
        }
      }
      replies++;
      await auditSlack(db, {
        orgId: post.orgId,
        action: "slack.notify",
        itemId: post.itemId,
        outcome: "allowed",
        detail: {
          slack_channel: post.channelId,
          comment_number: c.number,
          with_text: withText,
          ...(withText ? {} : { text_withheld: withheldReason }),
        },
      });
      if (leaseLostErr !== null) throw leaseLostErr;
    }
    return { replies, redactions };
  }

  async function withdrawDuplicate(
    post: ClaimedSlackPost,
    c: PendingSlackComment,
    ts: string,
    duplicateOf: string,
    withText: boolean,
    duplicateRecordedId: string | null,
  ): Promise<void> {
    log.error(
      `hub: slack: comment ${c.number} of post ${post.id} was sent twice (two workers held the post)`,
    );
    if (!withText) return; // nothing in it that a deleted comment would have to take back
    let refused: string | null = null;
    try {
      await api.updateMessage(
        post.channelId,
        ts,
        replyMessage(itemUrl(post.itemId), c, false, config.brandName),
      );
    } catch (err) {
      const permanent = slackPermanentRefusal(err);
      if (!permanent && duplicateRecordedId) {
        // Transient Slack failure (e.g. 429 rate limit or 5xx): leave the durable redaction row
        // unredacted so the next sweep retries stripping the duplicate text.
        log.error(
          `hub: slack: transient error stripping duplicate reply for comment ${c.number} of post ${post.id}; will retry on next sweep: ${redact(err)}`,
        );
        return;
      }
      refused = permanent?.code ?? (err instanceof SlackApiError ? err.kind : "not_replaced");
      log.error(
        `hub: slack: the second reply for comment ${c.number} of post ${post.id} could not be replaced and is given up: ${redact(err)}`,
      );
    }
    // Commit `redacted_at` and the terminal `slack.redact` audit row in one atomic transaction so
    // a permanent refusal can never be marked redacted while missing from `slack:given-up`.
    await completeSlackReplyRedaction(db, {
      id: duplicateRecordedId,
      isDuplicate: true,
      audit: {
        orgId: post.orgId,
        action: "slack.redact",
        itemId: post.itemId,
        outcome: refused === null ? "allowed" : "denied",
        ...(refused === null ? {} : { reason: refused }),
        detail: {
          slack_channel: post.channelId,
          slack_ts: ts,
          duplicate_of: duplicateOf,
          comment_number: c.number,
        },
      },
    });
  }

  let inFlight: Promise<{ replies: number; redactions: number }> | null = null;
  let again = false;
  async function runOnceInner(): Promise<{ replies: number; redactions: number }> {
    const total = { replies: 0, redactions: 0 };
    const sweepState = {
      updatesRateLimited: false,
      repliesRateLimited: false,
      postsRateLimited: false,
    };
    // Phase 1: Drain the dedicated known-timestamp redaction batch (`chat.update`) across ALL
    // due redaction candidates BEFORE recovery or comment delivery so a `chat.postMessage` or
    // `conversations.replies` 429 on Post 1 can never interrupt Post 2's `chat.update` redaction,
    // and channel-specific `chat.update` failures back off (`redact_next_attempt_at`) so 20 older
    // failing posts can never indefinitely starve newer healthy-channel redactions.
    const MAX_REDACTION_POSTS_PER_SWEEP = 200;
    const attemptedRedactionPosts = new Set<string>();
    while (!sweepState.updatesRateLimited && attemptedRedactionPosts.size < MAX_REDACTION_POSTS_PER_SWEEP) {
      const batch = await slackPostsNeedingRedaction(db, 20, [...attemptedRedactionPosts]);
      if (batch.length === 0) break;
      for (const candidate of batch) {
        if (sweepState.updatesRateLimited || attemptedRedactionPosts.size >= MAX_REDACTION_POSTS_PER_SWEEP) {
          break;
        }
        attemptedRedactionPosts.add(candidate.id);
        const post = await claimSlackPost(db, candidate.id, SLACK_POST_LEASE_MS, {
          requireRedactionDue: true,
        });
        if (!post) continue;
        const held = { post };
        let deferred = false;
        let succeeded = false;
        try {
          total.redactions += await redactPost(held);
          succeeded = true;
        } catch (err) {
          if (err instanceof SlackPostLeaseLost) {
            log.warn(`hub: slack: post ${post.id} was taken by another worker; this run left it`);
            continue;
          }
          log.error(`hub: slack: redactions for post ${post.id} failed: ${redact(err)}`);
          if (err instanceof SlackApiError && err.kind === "rate_limited") {
            sweepState.updatesRateLimited = true;
            const retryMs =
              typeof err.retryAfterSeconds === "number" && Number.isFinite(err.retryAfterSeconds)
                ? Math.max(1_000, err.retryAfterSeconds * 1000)
                : REDACT_RETRY_BACKOFF_MS;
            await deferSlackPostRedaction(db, held.post, retryMs);
            deferred = true;
            break;
          }
          await deferSlackPostRedaction(db, held.post, REDACT_RETRY_BACKOFF_MS);
          deferred = true;
        } finally {
          if (!deferred) {
            await releaseSlackPost(db, held.post, { clearRedactionBackoff: succeeded });
          }
        }
      }
    }
    // Phase 2: Reconcile uncertain claims and deliver pending comments using independent bounded
    // candidate batches (`slackPostsNeedingDelivery` + `slackPostsNeedingRecovery`) so 20 older
    // recovery-only posts can never starve newer pending comment deliveries, and a rate limit on
    // one Slack Web API method (`chat.update`, `conversations.replies`, `chat.postMessage`) never
    // terminates work for healthy methods in the same sweep.
    const [deliveryPosts, recoveryPosts] = await Promise.all([
      slackPostsNeedingDelivery(db),
      slackPostsNeedingRecovery(db),
    ]);
    const phase2Seen = new Set<string>();
    const phase2Candidates: SlackPostRow[] = [];
    for (const candidate of [...deliveryPosts, ...recoveryPosts]) {
      if (phase2Seen.has(candidate.id)) continue;
      phase2Seen.add(candidate.id);
      phase2Candidates.push(candidate);
    }
    for (const candidate of phase2Candidates) {
      if (sweepState.postsRateLimited && sweepState.repliesRateLimited) break;
      const post = await claimSlackPost(db, candidate.id, SLACK_POST_LEASE_MS);
      if (!post) continue;
      const held = { post };
      try {
        const r = await work(held, sweepState);
        total.replies += r.replies;
        total.redactions += r.redactions;
      } catch (err) {
        if (err instanceof SlackPostLeaseLost) {
          log.warn(`hub: slack: post ${post.id} was taken by another worker; this run left it`);
          continue;
        }
        log.error(`hub: slack: thread replies for post ${post.id} failed: ${redact(err)}`);
        if (err instanceof SlackApiError && err.kind === "rate_limited") {
          if (err.method === "conversations.replies") {
            sweepState.repliesRateLimited = true;
          } else if (err.method === "chat.update") {
            sweepState.updatesRateLimited = true;
          } else if (err.method === "chat.postMessage") {
            sweepState.postsRateLimited = true;
            if (sweepState.repliesRateLimited) break;
          } else {
            break;
          }
        }
      } finally {
        // Only our own lease: a post another worker holds now stays held.
        await releaseSlackPost(db, held.post);
      }
    }
    return total;
  }
  function runOnce(): Promise<{ replies: number; redactions: number }> {
    if (inFlight) {
      again = true;
      return inFlight;
    }
    inFlight = runOnceInner().finally(() => {
      inFlight = null;
      if (again) {
        again = false;
        kick();
      }
    });
    return inFlight;
  }

  let timer: NodeJS.Timeout | null = null;
  let kickTimer: NodeJS.Timeout | null = null;
  let stopped = false;
  const safeRun = () =>
    runOnce().catch((err) => log.error(`hub: slack: thread reply run failed: ${redact(err)}`));
  function kick(): void {
    if (stopped || kickTimer) return;
    kickTimer = setTimeout(() => {
      kickTimer = null;
      void safeRun();
    }, 250);
    kickTimer.unref();
  }

  return {
    precheck,
    post,
    runOnce,
    kick,
    start(intervalMs = SLACK_NOTIFY_INTERVAL_MS) {
      if (timer || stopped) return;
      timer = setInterval(() => void safeRun(), intervalMs);
      timer.unref();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      if (kickTimer) clearTimeout(kickTimer);
      timer = null;
      kickTimer = null;
      await inFlight?.catch(() => {});
    },
  };
}
