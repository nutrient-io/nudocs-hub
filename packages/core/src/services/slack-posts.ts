// Slack posts and the thread replies for comments (piece 2).
//
// The hub (apps/hub/src/slack-posts.ts) decides whether a post or a reply may carry details
// (the S3 audience rule) and talks to Slack; this file keeps the record: which item was posted
// where, how far each post's thread has been brought up to date (a comment-number cursor),
// which replies were sent, and which of them must now be replaced because their comment or item
// was deleted. No transaction is held across a Slack call: a worker claims a post with a lease,
// sends, then records each reply and moves the cursor in one short transaction.
// Before a post is sent, its item and channel are claimed (`slack_post_claims`), so a second
// request for the pair is refused rather than posting a second card (review finding R4).

import { and, asc, desc, eq, gt, isNotNull, isNull, lt, lte, notInArray, or, sql } from "drizzle-orm";
import { type Principal, resolveActor } from "../access.js";
import { type AuditInput, runAudited, writeAudit } from "../audit.js";
import type { Db, Executor } from "../db/client.js";
import {
  agents,
  auditEvents,
  comments,
  items,
  slackCommentMessages,
  slackDuplicateRedactions,
  slackInboundMessages,
  slackPostClaims,
  slackPosts,
  slackReplyClaims,
  users,
} from "../db/schema.js";
import { newId } from "../ids.js";
import {
  assertAgentTokenUnexpiredTx,
  type ShareActorVerification,
  verifyActorCredentialTx,
} from "./sharing.js";
import {
  type CheckItemAudienceInput,
  checkItemAudienceTx,
  type ItemAudienceCheck,
} from "./slack-audience.js";

export interface SlackPostRow {
  id: string;
  orgId: string;
  itemId: string;
  channelId: string;
  messageTs: string;
  notifiedThrough: number;
}

const postColumns = {
  id: slackPosts.id,
  orgId: slackPosts.orgId,
  itemId: slackPosts.itemId,
  channelId: slackPosts.channelId,
  messageTs: slackPosts.messageTs,
  notifiedThrough: slackPosts.notifiedThrough,
};

/** The item's highest comment number (0 without comments): a new post starts its cursor here. */
export async function highestCommentNumber(db: Db, itemId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`COALESCE(max(${comments.number}), 0)`.mapWith(Number) })
    .from(comments)
    .where(eq(comments.itemId, itemId));
  return row?.n ?? 0;
}

export async function findSlackPost(db: Db, itemId: string, channelId: string): Promise<SlackPostRow | null> {
  const [row] = await db
    .select(postColumns)
    .from(slackPosts)
    .where(and(eq(slackPosts.itemId, itemId), eq(slackPosts.channelId, channelId)));
  return row ?? null;
}

/** Looks up a tracked Artifact Hub post in Slack by its channel and parent message `ts`. */
export async function findSlackPostByMessageTs(
  db: Db,
  orgId: string,
  channelId: string,
  messageTs: string,
): Promise<SlackPostRow | null> {
  const [row] = await db
    .select(postColumns)
    .from(slackPosts)
    .where(
      and(
        eq(slackPosts.orgId, orgId),
        eq(slackPosts.channelId, channelId),
        eq(slackPosts.messageTs, messageTs),
      ),
    );
  return row ?? null;
}

/**
 * How long a claim still `posting` may be a holder that is waiting for Slack (the client gives a
 * call 15 s). An older one is reported as unconfirmed: its holder died, or is stuck, after it may
 * have posted. Only the answer's wording depends on it; no claim is ever posted over.
 */
export const SLACK_POST_CLAIM_ANSWER_MS = 120_000;

/**
 * The claim on an item and channel (`slack_post_claims`, review finding R4): this request holds it
 * (`claimed`), or another request holds or held it. `stale` says a `posting` claim is older than
 * SLACK_POST_CLAIM_ANSWER_MS.
 */
export type SlackPostClaim =
  | { claimed: true; id: string }
  | { claimed: false; state: "posting" | "unconfirmed" | "posted"; stale: boolean };

/**
 * Claims the item and channel before Slack is called, so a second request for the pair is
 * refused instead of posting a second card. A claim is never taken over: one whose outcome is not
 * known (Slack did not answer, or its holder died) stays until an operator removes it.
 */
export async function claimSlackPostChannel(
  db: Db,
  input: { orgId: string; itemId: string; channelId: string; userId: string; agentId: string | null },
  answerMs = SLACK_POST_CLAIM_ANSWER_MS,
): Promise<SlackPostClaim> {
  // A claim given back between the insert and the read is claimed on the next turn.
  for (let turn = 0; turn < 3; turn++) {
    const id = newId("slackPostClaim");
    let inserted: { id: string }[];
    try {
      inserted = await db
        .insert(slackPostClaims)
        .values({
          id,
          orgId: input.orgId,
          itemId: input.itemId,
          channelId: input.channelId,
          state: "posting",
          claimedByUserId: input.userId,
          claimedByAgentId: input.agentId,
        })
        .onConflictDoNothing({ target: [slackPostClaims.itemId, slackPostClaims.channelId] })
        .returning({ id: slackPostClaims.id });
    } catch (err) {
      // The insert may have committed and only its answer been lost. A row with this request's
      // own id says it holds the claim, and Slack has not been called, so it goes on: giving the
      // claim back and failing would only make the caller ask again for the same post. Anything
      // else (no row, or a lookup that fails) is the error it was.
      const [mine] = await db
        .select({ id: slackPostClaims.id })
        .from(slackPostClaims)
        .where(eq(slackPostClaims.id, id))
        .catch(() => []);
      if (mine) return { claimed: true, id };
      throw err;
    }
    if (inserted.length > 0) return { claimed: true, id };
    const [held] = await db
      .select({
        state: slackPostClaims.state,
        stale: sql<boolean>`${slackPostClaims.createdAt} < now() - make_interval(secs => ${answerMs / 1000})`,
      })
      .from(slackPostClaims)
      .where(and(eq(slackPostClaims.itemId, input.itemId), eq(slackPostClaims.channelId, input.channelId)));
    if (held) {
      return { claimed: false, state: held.state as "posting" | "unconfirmed" | "posted", stale: held.stale };
    }
  }
  return { claimed: false, state: "posting", stale: false };
}

/**
 * How young a claim must still be when its holder calls Slack. With the Slack client's 15 s per
 * call, no holder is still waiting for Slack once a claim is SLACK_POST_CLAIM_ANSWER_MS old, which
 * is what lets an operator clear an older one (docs/SLACK.md, "Posts the hub could not confirm").
 */
export const SLACK_POST_CLAIM_SEND_WITHIN_MS = 60_000;

/**
 * Whether this holder may call Slack now: its claim is still there, still `posting`, and younger
 * than `withinMs` by the database's clock. False after a stall, or when an operator removed it.
 */
export async function slackPostClaimFresh(
  db: Db,
  claimId: string,
  withinMs = SLACK_POST_CLAIM_SEND_WITHIN_MS,
): Promise<boolean> {
  const rows = await db
    .select({ id: slackPostClaims.id })
    .from(slackPostClaims)
    .where(
      and(
        eq(slackPostClaims.id, claimId),
        eq(slackPostClaims.state, "posting"),
        sql`${slackPostClaims.createdAt} > clock_timestamp() - make_interval(secs => ${withinMs / 1000})`,
      ),
    );
  return rows.length > 0;
}

/**
 * Final atomic pre-dispatch authorization transaction for a Slack post:
 * acquires `oidc-signin` -> `slack-bind` -> `org-feature-flag` -> `users` -> `agent_tokens` in
 * canonical lock order, re-verifies the initiating user's live OIDC session and bearer token,
 * evaluates the database-backed item & channel audience on the same snapshot, confirms the post
 * claim is still fresh (`clock_timestamp()`), and performs a final live-clock bearer expiry check
 * right before commit so `chat.postMessage` is called immediately with no intervening DB queries.
 */
export async function authorizeSlackPostClaim(
  db: Db,
  input: {
    claimId: string;
    principal: Principal;
    itemId: string;
    channelId: string;
    audienceInput: CheckItemAudienceInput;
    verification?: ShareActorVerification;
    withinMs?: number;
  },
): Promise<{ fresh: boolean; audienceCheck: ItemAudienceCheck }> {
  const actor = await resolveActor(db, input.principal);
  const withinMs = input.withinMs ?? SLACK_POST_CLAIM_SEND_WITHIN_MS;
  return runAudited(db, async (tx) => {
    if (input.audienceInput.slackMembers) {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`oidc-signin:${input.audienceInput.orgId}`}::text, 0))`,
      );
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`slack-bind:${input.audienceInput.orgId}:${input.audienceInput.slackMembers.slackTeamId}`}::text, 0))`,
      );
    }
    await verifyActorCredentialTx(tx, actor, "slack.post", ["share"], input.verification, {
      itemId: input.itemId,
      slack_channel: input.channelId,
    });
    // Lock the item row FOR SHARE in canonical order (after user/token locks) so any in-flight
    // sharing change or deletion commits before the audience snapshot is read.
    await tx
      .select({ id: items.id })
      .from(items)
      .where(and(eq(items.id, input.itemId), eq(items.orgId, actor.orgId), isNull(items.deletedAt)))
      .for("share");
    const audienceCheck = await checkItemAudienceTx(tx, input.audienceInput);
    const rows = await tx
      .select({ id: slackPostClaims.id })
      .from(slackPostClaims)
      .where(
        and(
          eq(slackPostClaims.id, input.claimId),
          eq(slackPostClaims.state, "posting"),
          sql`${slackPostClaims.createdAt} > clock_timestamp() - make_interval(secs => ${withinMs / 1000})`,
        ),
      );
    await assertAgentTokenUnexpiredTx(tx, actor, "slack.post", {
      itemId: input.itemId,
      slack_channel: input.channelId,
    });
    return { fresh: rows.length > 0, audienceCheck };
  });
}

/** Slack did not answer the post: the card may be in the channel. Only the holder's own claim. */
export async function markSlackPostClaimUnconfirmed(db: Db, claimId: string): Promise<void> {
  await db
    .update(slackPostClaims)
    .set({ state: "unconfirmed" })
    .where(and(eq(slackPostClaims.id, claimId), eq(slackPostClaims.state, "posting")));
}

/** Slack took the post (`messageTs`): the claim says so, whether or not `slack_posts` has the row. */
export async function markSlackPostClaimPosted(db: Db, claimId: string, messageTs: string): Promise<void> {
  await db
    .update(slackPostClaims)
    .set({ state: "posted", messageTs })
    .where(and(eq(slackPostClaims.id, claimId), eq(slackPostClaims.state, "posting")));
}

/** Slack refused the post, so nothing was posted: the holder gives its claim back. */
export async function releaseSlackPostClaim(db: Db, claimId: string): Promise<void> {
  await db
    .delete(slackPostClaims)
    .where(and(eq(slackPostClaims.id, claimId), eq(slackPostClaims.state, "posting")));
}

/**
 * Records a post after Slack accepted it. The cursor starts at the item's highest comment number
 * read before posting, so comments made before the post are never replayed into its thread.
 * With `claimId`, the claim is marked posted in the same transaction. Returns null when the item
 * already has a post in that channel (one recorded by a hub that does not claim, during a
 * rolling deploy, or written by a test).
 */
export async function recordSlackPost(
  db: Db,
  input: {
    orgId: string;
    itemId: string;
    channelId: string;
    messageTs: string;
    postedByUserId: string;
    postedByAgentId: string | null;
    notifiedThrough: number;
    claimId?: string;
  },
): Promise<SlackPostRow | null> {
  const { claimId, ...values } = input;
  const id = newId("slackPost");
  return db.transaction(async (tx) => {
    const rows = await tx
      .insert(slackPosts)
      .values({ id, ...values })
      .onConflictDoNothing({ target: [slackPosts.itemId, slackPosts.channelId] })
      .returning(postColumns);
    if (claimId !== undefined) {
      await tx
        .update(slackPostClaims)
        .set({ state: "posted", messageTs: values.messageTs })
        .where(and(eq(slackPostClaims.id, claimId), eq(slackPostClaims.state, "posting")));
    }
    return rows[0] ?? null;
  });
}

// A reply that must be replaced: sent with text, not yet replaced, and either explicitly marked
// for redaction (e.g. audience revoked while `chat.postMessage` was in flight) or its comment
// deleted, gone (the item was deleted, which removes its comments), or its item tombstoned.
const needsRedaction = and(
  eq(slackCommentMessages.withText, true),
  isNull(slackCommentMessages.redactedAt),
  or(
    isNotNull(slackCommentMessages.redactRequestedAt),
    sql`NOT EXISTS (SELECT 1 FROM ${comments} c JOIN ${items} i ON i.id = c.item_id
          WHERE c.id = ${slackCommentMessages.commentId} AND c.body IS NOT NULL AND i.deleted_at IS NULL)`,
  ),
);

/** Maximum bounded reconciliation sweeps for an `unconfirmed` claim before pausing until deletion. */
export const MAX_SLACK_REPLY_RECOVERY_ATTEMPTS = 5;
/** Maximum bounded cooldown retries for a repairable `recovery_failed` full-text claim. */
export const MAX_SLACK_REPLY_FAILED_RECOVERY_ATTEMPTS = 10;

/**
 * True when the comment or its item is no longer live — covering BOTH soft deletion
 * (`comments.body IS NULL` / `items.deleted_at IS NOT NULL`) AND hard deletion (manual item
 * deletion, retention purge, thread deletion, or deleting a thread's last comment).
 */
const claimCommentOrItemDeleted = sql`NOT EXISTS (
  SELECT 1 FROM ${comments} c
  JOIN ${items} i ON i.id = c.item_id
  WHERE c.id = ${slackReplyClaims.commentId}
    AND c.body IS NOT NULL
    AND i.deleted_at IS NULL
)`;

/** Shared recovery-eligibility predicate for `slackPostsWithWork` and `pendingSlackReplyClaims`. */
const claimEligibleForRecovery = sql`(
  ${slackReplyClaims.messageTs} IS NOT NULL
  OR ${slackReplyClaims.state} = 'sending'
  OR (
    ${slackReplyClaims.state} = 'unconfirmed'
    AND ${slackReplyClaims.recoveryAttempts} < ${MAX_SLACK_REPLY_RECOVERY_ATTEMPTS}
  )
  OR (
    ${slackReplyClaims.state} = 'unconfirmed'
    AND ${slackReplyClaims.recoveryAttempts} >= ${MAX_SLACK_REPLY_RECOVERY_ATTEMPTS}
    AND ${slackReplyClaims.withText} = true
    AND ${slackReplyClaims.deletionRetryDone} = false
    AND ${claimCommentOrItemDeleted}
  )
  OR (
    ${slackReplyClaims.state} = 'recovery_failed'
    AND ${slackReplyClaims.withText} = true
    AND (
      ${slackReplyClaims.recoveryCursor} IS NOT NULL
      OR (
        ${slackReplyClaims.recoveryAttempts} < ${MAX_SLACK_REPLY_FAILED_RECOVERY_ATTEMPTS}
        AND ${slackReplyClaims.updatedAt} <= clock_timestamp() - interval '5 minutes'
      )
      OR (
        ${slackReplyClaims.recoveryAttempts} <= ${MAX_SLACK_REPLY_FAILED_RECOVERY_ATTEMPTS}
        AND ${slackReplyClaims.deletionRetryDone} = false
        AND ${claimCommentOrItemDeleted}
      )
      OR (
        ${slackReplyClaims.recoveryAttempts} = ${MAX_SLACK_REPLY_FAILED_RECOVERY_ATTEMPTS + 1}
        AND ${slackReplyClaims.deletionRetryDone} = false
        AND ${claimCommentOrItemDeleted}
        AND ${slackReplyClaims.updatedAt} <= clock_timestamp() - interval '5 minutes'
      )
    )
  )
)`;

/**
 * Unleased posts with pending known-timestamp redactions (primary, duplicate, or confirmed claim ts)
 * whose redaction retry backoff has elapsed (`redact_next_attempt_at IS NULL OR <= now`), ordered
 * with fresh (never-failed) posts first and backed-off posts next so 20 older failing posts can
 * never indefinitely starve newer healthy-channel redactions.
 */
export async function slackPostsNeedingRedaction(
  db: Db,
  limit = 20,
  excludePostIds?: readonly string[],
): Promise<SlackPostRow[]> {
  const unleased = or(isNull(slackPosts.leaseUntil), lt(slackPosts.leaseUntil, sql`now()`));
  const redactionDue = or(
    isNull(slackPosts.redactNextAttemptAt),
    lte(slackPosts.redactNextAttemptAt, sql`clock_timestamp()`),
  );
  return db
    .select(postColumns)
    .from(slackPosts)
    .where(
      and(
        unleased,
        redactionDue,
        ...(excludePostIds && excludePostIds.length > 0
          ? [notInArray(slackPosts.id, [...excludePostIds])]
          : []),
        or(
          sql`EXISTS (SELECT 1 FROM ${slackCommentMessages} WHERE ${slackCommentMessages.postId} = ${slackPosts.id}
                AND ${needsRedaction})`,
          sql`EXISTS (SELECT 1 FROM ${slackDuplicateRedactions} WHERE ${slackDuplicateRedactions.postId} = ${slackPosts.id}
                AND ${slackDuplicateRedactions.redactedAt} IS NULL)`,
          sql`EXISTS (SELECT 1 FROM ${slackReplyClaims} WHERE ${slackReplyClaims.postId} = ${slackPosts.id}
                AND ${slackReplyClaims.messageTs} IS NOT NULL)`,
        ),
      ),
    )
    .orderBy(
      asc(sql`COALESCE(${slackPosts.redactNextAttemptAt}, to_timestamp(0))`),
      asc(slackPosts.createdAt),
    )
    .limit(limit);
}

/**
 * Unleased posts with actionable pending outbound comments (`c.number > notified_through`),
 * oldest first. Excludes posts whose first actionable delivery is currently blocked by a
 * `sending` claim (uncertain previous send), which remain eligible in `slackPostsNeedingRecovery`
 * so 20 posts waiting on `conversations.replies` recovery can never crowd out healthy deliveries.
 */
export async function slackPostsNeedingDelivery(db: Db, limit = 20): Promise<SlackPostRow[]> {
  const unleased = or(isNull(slackPosts.leaseUntil), lt(slackPosts.leaseUntil, sql`now()`));
  return db
    .select(postColumns)
    .from(slackPosts)
    .where(
      and(
        unleased,
        sql`EXISTS (SELECT 1 FROM ${comments} c WHERE c.item_id = ${slackPosts.itemId}
              AND c.number > ${slackPosts.notifiedThrough})`,
        sql`NOT EXISTS (
          SELECT 1 FROM ${slackReplyClaims} rc
          WHERE rc.post_id = ${slackPosts.id}
            AND rc.state = 'sending'
            AND rc.comment_number = (
              SELECT MIN(c2.number)
              FROM ${comments} c2
              WHERE c2.item_id = ${slackPosts.itemId}
                AND c2.number > ${slackPosts.notifiedThrough}
                AND c2.body IS NOT NULL
                AND NOT EXISTS (
                  SELECT 1 FROM ${slackInboundMessages} sim
                  WHERE sim.post_id = ${slackPosts.id}
                    AND sim.comment_id = c2.id
                )
            )
        )`,
      ),
    )
    .orderBy(asc(slackPosts.createdAt))
    .limit(limit);
}

/** Unleased posts with eligible reply-recovery claims, oldest first. */
export async function slackPostsNeedingRecovery(db: Db, limit = 20): Promise<SlackPostRow[]> {
  const unleased = or(isNull(slackPosts.leaseUntil), lt(slackPosts.leaseUntil, sql`now()`));
  return db
    .select(postColumns)
    .from(slackPosts)
    .where(
      and(
        unleased,
        sql`EXISTS (SELECT 1 FROM ${slackReplyClaims} WHERE ${slackReplyClaims.postId} = ${slackPosts.id}
              AND ${claimEligibleForRecovery})`,
      ),
    )
    .orderBy(asc(slackPosts.createdAt))
    .limit(limit);
}

/**
 * Posts with something to do and no live lease, selecting pending known-timestamp redactions,
 * outbound comment deliveries, and reply recoveries in independent bounded batches so 20 older
 * posts stuck on `conversations.replies` rate limits can never starve newer redactions or
 * outbound comment deliveries.
 */
export async function slackPostsWithWork(db: Db, limit = 20): Promise<SlackPostRow[]> {
  const [redactionPosts, deliveryPosts, recoveryPosts] = await Promise.all([
    slackPostsNeedingRedaction(db, limit),
    slackPostsNeedingDelivery(db, limit),
    slackPostsNeedingRecovery(db, limit),
  ]);
  const seen = new Set<string>();
  const merged: SlackPostRow[] = [];
  for (const post of [...redactionPosts, ...deliveryPosts, ...recoveryPosts]) {
    if (seen.has(post.id)) continue;
    seen.add(post.id);
    merged.push(post);
  }
  return merged;
}

/**
 * A post held under a lease. `lease` names this holder: it is the lease's end as Postgres wrote
 * it, to the microsecond. A post can be claimed only once its lease has run out, so every later
 * claim ends later, and no two holders ever have the same value. Renewing and releasing ask for
 * it, so a worker that lost the post to another cannot extend or end the other's lease.
 */
export interface ClaimedSlackPost extends SlackPostRow {
  lease: string;
  /** True when `redact_next_attempt_at` is null or <= Postgres `clock_timestamp()` at claim time. */
  redactionDue: boolean;
}

const claimedColumns = {
  ...postColumns,
  lease: sql<string>`${slackPosts.leaseUntil}::text`,
  redactionDue: sql<boolean>`(${slackPosts.redactNextAttemptAt} IS NULL OR ${slackPosts.redactNextAttemptAt} <= clock_timestamp())`,
};
const leaseIs = (lease: string) => sql`${slackPosts.leaseUntil} = ${lease}::timestamptz`;

/** Takes the post's lease for `leaseMs`, unless another worker holds a live one. */
export async function claimSlackPost(
  db: Db,
  postId: string,
  leaseMs: number,
  opts?: { requireRedactionDue?: boolean },
): Promise<ClaimedSlackPost | null> {
  const rows = await db
    .update(slackPosts)
    .set({ leaseUntil: sql`clock_timestamp() + make_interval(secs => ${leaseMs / 1000})` })
    .where(
      and(
        eq(slackPosts.id, postId),
        or(isNull(slackPosts.leaseUntil), lt(slackPosts.leaseUntil, sql`clock_timestamp()`)),
        ...(opts?.requireRedactionDue
          ? [
              or(
                isNull(slackPosts.redactNextAttemptAt),
                lte(slackPosts.redactNextAttemptAt, sql`clock_timestamp()`),
              ),
            ]
          : []),
      ),
    )
    .returning(claimedColumns);
  return rows[0] ?? null;
}

/**
 * Extends a lease this worker still holds by `leaseMs` from now, and returns the post with its
 * new lease. Null when the post was taken by another worker meanwhile (the lease had run out):
 * the caller must stop working the post. Asked for before every Slack call, so a post with many
 * comments is not taken from a worker that is still sending.
 */
export async function renewSlackPostLease(
  db: Db,
  post: ClaimedSlackPost,
  leaseMs: number,
): Promise<ClaimedSlackPost | null> {
  const rows = await db
    .update(slackPosts)
    .set({ leaseUntil: sql`clock_timestamp() + make_interval(secs => ${leaseMs / 1000})` })
    .where(and(eq(slackPosts.id, post.id), leaseIs(post.lease)))
    .returning(claimedColumns);
  return rows[0] ?? null;
}

/** Ends the lease, only if it is still this worker's. False when another worker holds the post. */
export async function releaseSlackPost(
  db: Db,
  post: ClaimedSlackPost,
  opts?: { clearRedactionBackoff?: boolean },
): Promise<boolean> {
  const rows = await db
    .update(slackPosts)
    .set({
      leaseUntil: null,
      ...(opts?.clearRedactionBackoff ? { redactNextAttemptAt: null } : {}),
    })
    .where(and(eq(slackPosts.id, post.id), leaseIs(post.lease)))
    .returning({ id: slackPosts.id });
  return rows.length > 0;
}

/**
 * Releases the post lease AND persists a redaction retry backoff (`redact_next_attempt_at`) so
 * channel-specific `chat.update` failures on older posts never starve newer redactions across
 * bounded priority sweeps.
 */
export async function deferSlackPostRedaction(
  db: Db,
  post: ClaimedSlackPost,
  delayMs: number,
): Promise<boolean> {
  const clampedMs = Math.max(1_000, delayMs);
  const rows = await db
    .update(slackPosts)
    .set({
      leaseUntil: null,
      redactNextAttemptAt: sql`clock_timestamp() + make_interval(secs => ${clampedMs / 1000})`,
    })
    .where(and(eq(slackPosts.id, post.id), leaseIs(post.lease)))
    .returning({ id: slackPosts.id });
  return rows.length > 0;
}

/**
 * Persists a redaction retry backoff (`redact_next_attempt_at`) WITHOUT releasing the post lease,
 * so Phase 2 can continue comment delivery and claim recovery on the same post after a redaction
 * failure instead of aborting the whole post.
 */
export async function setSlackPostRedactionBackoff(
  db: Db,
  post: ClaimedSlackPost,
  delayMs: number,
): Promise<boolean> {
  const clampedMs = Math.max(1_000, delayMs);
  const rows = await db
    .update(slackPosts)
    .set({
      redactNextAttemptAt: sql`clock_timestamp() + make_interval(secs => ${clampedMs / 1000})`,
    })
    .where(and(eq(slackPosts.id, post.id), leaseIs(post.lease)))
    .returning({ id: slackPosts.id });
  return rows.length > 0;
}

export interface PendingSlackComment {
  id: string;
  number: number;
  /** Null when the comment was deleted before it was sent: it is skipped, never sent. */
  body: string | null;
  /** "Alice", or "claude-code (agent for Alice)". */
  authorName: string;
  /** True when this comment was ingested from a Slack reply on this exact post (never echoed back). */
  fromThisPost: boolean;
}

/** The comments past the post's cursor, lowest number first. */
export async function pendingSlackComments(
  db: Db,
  post: SlackPostRow,
  limit = 20,
): Promise<PendingSlackComment[]> {
  const rows = await db
    .select({
      id: comments.id,
      number: comments.number,
      body: comments.body,
      person: users.displayName,
      agent: agents.name,
      inboundId: slackInboundMessages.id,
    })
    .from(comments)
    .leftJoin(users, and(eq(users.orgId, comments.orgId), eq(users.id, comments.authorUserId)))
    .leftJoin(agents, and(eq(agents.orgId, comments.orgId), eq(agents.id, comments.actorAgentId)))
    .leftJoin(
      slackInboundMessages,
      and(eq(slackInboundMessages.postId, post.id), eq(slackInboundMessages.commentId, comments.id)),
    )
    .where(and(eq(comments.itemId, post.itemId), gt(comments.number, post.notifiedThrough)))
    .orderBy(asc(comments.number))
    .limit(limit);
  return rows.map((r) => ({
    id: r.id,
    number: r.number,
    body: r.body,
    authorName: r.agent
      ? r.person
        ? `${r.agent} (agent for ${r.person})`
        : r.agent
      : (r.person ?? "Someone"),
    fromThisPost: r.inboundId !== null,
  }));
}

/** Re-reads one pending comment's live body and metadata immediately before Slack delivery. */
export async function readPendingSlackComment(
  db: Db,
  post: SlackPostRow,
  commentId: string,
): Promise<PendingSlackComment | null> {
  const rows = await db
    .select({
      id: comments.id,
      number: comments.number,
      body: comments.body,
      person: users.displayName,
      agent: agents.name,
      inboundId: slackInboundMessages.id,
    })
    .from(comments)
    .leftJoin(users, and(eq(users.orgId, comments.orgId), eq(users.id, comments.authorUserId)))
    .leftJoin(agents, and(eq(agents.orgId, comments.orgId), eq(agents.id, comments.actorAgentId)))
    .leftJoin(
      slackInboundMessages,
      and(eq(slackInboundMessages.postId, post.id), eq(slackInboundMessages.commentId, comments.id)),
    )
    .where(and(eq(comments.orgId, post.orgId), eq(comments.itemId, post.itemId), eq(comments.id, commentId)))
    .limit(1);
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    number: r.number,
    body: r.body,
    authorName: r.agent
      ? r.person
        ? `${r.agent} (agent for ${r.person})`
        : r.agent
      : (r.person ?? "Someone"),
    fromThisPost: r.inboundId !== null,
  };
}

async function insertOrFindSlackReplyClaimTx(
  tx: Executor,
  input: {
    post: ClaimedSlackPost;
    commentId: string;
    commentNumber: number;
    withText: boolean;
  },
): Promise<
  | { status: "lease_lost" }
  | { status: "already_delivered" }
  | { status: "claimed"; claimId: string }
  | { status: "existing"; claim: SlackReplyClaimRow }
> {
  for (let turn = 0; turn < 3; turn++) {
    const [alreadyRecorded] = await tx
      .select({ id: slackCommentMessages.id })
      .from(slackCommentMessages)
      .where(
        and(
          eq(slackCommentMessages.postId, input.post.id),
          eq(slackCommentMessages.commentId, input.commentId),
        ),
      );
    if (alreadyRecorded || input.post.notifiedThrough >= input.commentNumber) {
      return { status: "already_delivered" };
    }

    const id = newId("slackReplyClaim");
    const inserted = await tx
      .insert(slackReplyClaims)
      .values({
        id,
        orgId: input.post.orgId,
        postId: input.post.id,
        commentId: input.commentId,
        commentNumber: input.commentNumber,
        withText: input.withText,
        state: "sending",
      })
      .onConflictDoNothing({ target: [slackReplyClaims.postId, slackReplyClaims.commentId] })
      .returning({ id: slackReplyClaims.id });
    if (inserted[0]) return { status: "claimed", claimId: inserted[0].id };

    const [existing] = await tx
      .select({
        id: slackReplyClaims.id,
        commentId: slackReplyClaims.commentId,
        commentNumber: slackReplyClaims.commentNumber,
        withText: slackReplyClaims.withText,
        state: slackReplyClaims.state,
        messageTs: slackReplyClaims.messageTs,
        recoveryAttempts: slackReplyClaims.recoveryAttempts,
        recoveryCursor: slackReplyClaims.recoveryCursor,
        createdAt: slackReplyClaims.createdAt,
      })
      .from(slackReplyClaims)
      .where(
        and(eq(slackReplyClaims.postId, input.post.id), eq(slackReplyClaims.commentId, input.commentId)),
      );
    if (existing) {
      return {
        status: "existing",
        claim: {
          id: existing.id,
          commentId: existing.commentId,
          commentNumber: existing.commentNumber,
          withText: existing.withText,
          state: existing.state as "sending" | "unconfirmed" | "recovery_failed",
          messageTs: existing.messageTs,
          recoveryAttempts: existing.recoveryAttempts,
          recoveryCursor: existing.recoveryCursor,
          createdAt: existing.createdAt,
        },
      };
    }
    // The conflicting claim was deleted between INSERT and SELECT (e.g. concurrent release after
    // definitive Slack refusal): loop and re-attempt INSERT so ONLY a persisted RETURNING row
    // ever returns `claimed`.
  }
  return { status: "lease_lost" };
}

/**
 * Atomically prepares AND claims one outbound Slack thread reply in ONE single transaction right
 * before `chat.postMessage`: acquires `oidc-signin` -> `slack-bind` -> `items FOR SHARE` ->
 * `slack_posts` lease renewal -> `slack_reply_claims` insert in canonical lock order, evaluates
 * the DB-backed audience check, reads the live comment body, computes `withText`, and persists the
 * durable `sending` claim on that exact same snapshot so a concurrent grant revocation or comment
 * deletion can never slip between authorization and durable claim insertion.
 */
export async function prepareSlackReplyDelivery(
  db: Db,
  input: {
    post: ClaimedSlackPost;
    commentId: string;
    commentNumber: number;
    leaseMs: number;
    audienceInput: CheckItemAudienceInput;
    audienceOk: boolean;
    audiencePublic: boolean;
    audienceErrorReason: string | null;
  },
): Promise<
  | { status: "lease_lost" }
  | { status: "item_deleted" }
  | { status: "skip"; post: ClaimedSlackPost }
  | { status: "already_delivered"; post: ClaimedSlackPost }
  | { status: "existing"; claim: SlackReplyClaimRow; post: ClaimedSlackPost }
  | {
      status: "claimed";
      claimId: string;
      post: ClaimedSlackPost;
      audienceCheck: Extract<ItemAudienceCheck, { found: true }>;
      comment: PendingSlackComment;
      withText: boolean;
      withheldReason: string | null;
    }
> {
  return db.transaction(async (tx) => {
    if (input.audienceInput.slackMembers) {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`oidc-signin:${input.audienceInput.orgId}`}::text, 0))`,
      );
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`slack-bind:${input.audienceInput.orgId}:${input.audienceInput.slackMembers.slackTeamId}`}::text, 0))`,
      );
    }
    const [liveItem] = await tx
      .select({ id: items.id })
      .from(items)
      .where(and(eq(items.id, input.post.itemId), eq(items.orgId, input.post.orgId), isNull(items.deletedAt)))
      .for("share");
    if (!liveItem) return { status: "item_deleted" };

    const [renewed] = await tx
      .update(slackPosts)
      .set({ leaseUntil: sql`clock_timestamp() + make_interval(secs => ${input.leaseMs / 1000})` })
      .where(and(eq(slackPosts.id, input.post.id), leaseIs(input.post.lease)))
      .returning(claimedColumns);
    if (!renewed) return { status: "lease_lost" };

    const audienceCheck = await checkItemAudienceTx(tx, input.audienceInput);
    if (!audienceCheck.found) return { status: "item_deleted" };

    const rows = await tx
      .select({
        id: comments.id,
        number: comments.number,
        body: comments.body,
        person: users.displayName,
        agent: agents.name,
        inboundId: slackInboundMessages.id,
      })
      .from(comments)
      .leftJoin(users, and(eq(users.orgId, comments.orgId), eq(users.id, comments.authorUserId)))
      .leftJoin(agents, and(eq(agents.orgId, comments.orgId), eq(agents.id, comments.actorAgentId)))
      .leftJoin(
        slackInboundMessages,
        and(eq(slackInboundMessages.postId, input.post.id), eq(slackInboundMessages.commentId, comments.id)),
      )
      .where(
        and(
          eq(comments.orgId, input.post.orgId),
          eq(comments.itemId, input.post.itemId),
          eq(comments.id, input.commentId),
        ),
      )
      .limit(1);
    const r = rows[0];
    const comment: PendingSlackComment | null = r
      ? {
          id: r.id,
          number: r.number,
          body: r.body,
          authorName: r.agent
            ? r.person
              ? `${r.agent} (agent for ${r.person})`
              : r.agent
            : (r.person ?? "Someone"),
          fromThisPost: r.inboundId !== null,
        }
      : null;
    if (!comment || comment.body === null || comment.fromThisPost) {
      return { status: "skip", post: renewed };
    }

    const publicOnly = input.audienceOk && input.audiencePublic && !audienceCheck.openToOrganisation;
    const withText =
      input.audienceOk &&
      audienceCheck.item.dataClass === "working" &&
      audienceCheck.everyoneCanView &&
      !audienceCheck.unverifiedMember &&
      !publicOnly;
    const withheldReason = withText
      ? null
      : input.audienceOk
        ? audienceCheck.item.dataClass !== "working"
          ? "data_class"
          : audienceCheck.unverifiedMember
            ? "audience_unverified"
            : !audienceCheck.everyoneCanView
              ? "audience_no_access"
              : "channel_public"
        : input.audienceErrorReason;

    const claimed = await insertOrFindSlackReplyClaimTx(tx, {
      post: renewed,
      commentId: input.commentId,
      commentNumber: comment.number,
      withText,
    });
    if (claimed.status === "lease_lost") return { status: "lease_lost" };
    if (claimed.status === "already_delivered") return { status: "already_delivered", post: renewed };
    if (claimed.status === "existing") return { status: "existing", claim: claimed.claim, post: renewed };
    return {
      status: "claimed",
      claimId: claimed.claimId,
      post: renewed,
      audienceCheck,
      comment,
      withText,
      withheldReason,
    };
  });
}

/**
 * Moves the cursor to `through` (never backwards) and, when a reply was sent, records it, in one
 * transaction. A crash after Slack accepted the reply and before this commit sends it again on
 * the next run: at least once, never lost.
 *
 * One reply is recorded per comment. `duplicateOf` is the recorded reply's `ts` when this comment
 * already had one and `reply` is a second message for it (another worker took the post while this
 * one was sending): the second message is in Slack and in no row, so the caller must deal with it
 * now. Null otherwise.
 */
export interface SlackReplyClaimRow {
  id: string;
  commentId: string;
  commentNumber: number;
  withText: boolean;
  state: "sending" | "unconfirmed" | "recovery_failed";
  /** Confirmed Slack `message_ts` persisted immediately after `chat.postMessage` returns, before post-send audience verification. */
  messageTs?: string | null;
  recoveryAttempts: number;
  recoveryCursor: string | null;
  /** Persisted start state for an in-progress paginated scan (`recoveryCursor !== null`). */
  recoveryStartedAfterDeletion?: boolean;
  createdAt: Date;
  /** True when the comment or item is ALREADY deleted at the moment this sweep samples the claim. */
  isDeleted?: boolean;
}

/**
 * Atomically verifies/renews the post lease, confirms the comment has not already been delivered
 * or passed, and claims `(post.id, commentId)` before `chat.postMessage` is invoked.
 */
export async function claimSlackReply(
  db: Db,
  input: {
    post: ClaimedSlackPost;
    leaseMs?: number;
    commentId: string;
    commentNumber: number;
    withText: boolean;
  },
): Promise<
  | { status: "lease_lost" }
  | { status: "already_delivered"; post: ClaimedSlackPost }
  | { status: "claimed"; claimId: string; post: ClaimedSlackPost }
  | { status: "existing"; claim: SlackReplyClaimRow; post: ClaimedSlackPost }
> {
  const leaseMs = input.leaseMs ?? 60_000;
  return db.transaction(async (tx) => {
    const [renewed] = await tx
      .update(slackPosts)
      .set({ leaseUntil: sql`clock_timestamp() + make_interval(secs => ${leaseMs / 1000})` })
      .where(and(eq(slackPosts.id, input.post.id), leaseIs(input.post.lease)))
      .returning(claimedColumns);
    if (!renewed) return { status: "lease_lost" };

    const result = await insertOrFindSlackReplyClaimTx(tx, {
      post: renewed,
      commentId: input.commentId,
      commentNumber: input.commentNumber,
      withText: input.withText,
    });
    if (result.status === "lease_lost") return { status: "lease_lost" };
    if (result.status === "already_delivered") return { status: "already_delivered", post: renewed };
    if (result.status === "existing") return { status: "existing", claim: result.claim, post: renewed };
    return { status: "claimed", claimId: result.claimId, post: renewed };
  });
}

/** Releases a `sending` claim when Slack definitively rejected the call without creating a message. */
export async function releaseSlackReplyClaim(db: Db, claimId: string): Promise<void> {
  await db
    .delete(slackReplyClaims)
    .where(
      and(
        eq(slackReplyClaims.id, claimId),
        eq(slackReplyClaims.state, "sending"),
        isNull(slackReplyClaims.messageTs),
      ),
    );
}

/**
 * Durably persists Slack's confirmed `message_ts` on the claim IMMEDIATELY after
 * `chat.postMessage` returns (BEFORE any post-send audience re-verification network call), so a
 * restart or stale recovery worker can never lose the exact timestamp even if
 * `conversations.replies` is unavailable or already recorded a terminal refusal.
 */
export async function recordSlackReplyClaimMessageTs(
  db: Db,
  claimId: string,
  messageTs: string,
): Promise<void> {
  await db
    .update(slackReplyClaims)
    .set({
      messageTs,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(and(eq(slackReplyClaims.id, claimId), isNull(slackReplyClaims.messageTs)));
}

/**
 * Lists claims on this post that need reconciliation:
 * - every `sending` claim (confirmed-ts pending post-send verification, or uncertain outcome from an interrupted/timed-out attempt),
 * - `unconfirmed` claims still within the bounded sweep budget (`recovery_attempts < 5`), and
 * - `unconfirmed` with-text claims whose comment or item was deleted (one final check to discover
 *   and redact any late-arriving Slack message).
 */
export async function pendingSlackReplyClaims(db: Db, postId: string): Promise<SlackReplyClaimRow[]> {
  const rows = await db
    .select({
      id: slackReplyClaims.id,
      commentId: slackReplyClaims.commentId,
      commentNumber: slackReplyClaims.commentNumber,
      withText: slackReplyClaims.withText,
      state: slackReplyClaims.state,
      messageTs: slackReplyClaims.messageTs,
      recoveryAttempts: slackReplyClaims.recoveryAttempts,
      recoveryCursor: slackReplyClaims.recoveryCursor,
      recoveryStartedAfterDeletion: slackReplyClaims.recoveryStartedAfterDeletion,
      createdAt: slackReplyClaims.createdAt,
      isDeleted: sql<boolean>`${claimCommentOrItemDeleted}`,
    })
    .from(slackReplyClaims)
    .where(and(eq(slackReplyClaims.postId, postId), claimEligibleForRecovery))
    .orderBy(asc(slackReplyClaims.commentNumber));
  return rows.map((r) => ({
    ...r,
    state: r.state as "sending" | "unconfirmed" | "recovery_failed",
    recoveryStartedAfterDeletion: Boolean(r.recoveryStartedAfterDeletion),
    isDeleted: Boolean(r.isDeleted),
  }));
}

export interface SlackReplyClaimExpectation {
  state: "sending" | "unconfirmed" | "recovery_failed";
  recoveryAttempts: number;
  recoveryCursor: string | null;
}

export type SlackReplyRecoveryWriteResult =
  | { status: "lease_lost" }
  | { status: "updated"; post: ClaimedSlackPost }
  | { status: "stale"; post: ClaimedSlackPost };

const expectedClaimMatches = (claimId: string, expected: SlackReplyClaimExpectation) =>
  and(
    eq(slackReplyClaims.id, claimId),
    eq(slackReplyClaims.state, expected.state),
    eq(slackReplyClaims.recoveryAttempts, expected.recoveryAttempts),
    expected.recoveryCursor === null
      ? isNull(slackReplyClaims.recoveryCursor)
      : eq(slackReplyClaims.recoveryCursor, expected.recoveryCursor),
    // Never let an unknown-outcome recovery transition overwrite or exhaust a claim whose send
    // timestamp has already been confirmed by `recordSlackReplyClaimMessageTs`.
    isNull(slackReplyClaims.messageTs),
  );

/**
 * Atomically verifies/renews the post lease AND persists pagination progress across sweeps when
 * `conversations.replies` hit its per-sweep page bound (or page-2+ 429) without consuming a
 * recovery miss attempt, guarding against stale workers overwriting newer progress.
 */
export async function saveSlackReplyRecoveryCursor(
  db: Db,
  input: {
    post: ClaimedSlackPost;
    leaseMs: number;
    claimId: string;
    cursor: string;
    expected: SlackReplyClaimExpectation;
    /** Whether the comment/item was ALREADY deleted when this paginated scan started. */
    startedAfterDeletion?: boolean;
  },
): Promise<SlackReplyRecoveryWriteResult> {
  const startedAfterDeletion = Boolean(input.startedAfterDeletion);
  return db.transaction(async (tx) => {
    const [renewed] = await tx
      .update(slackPosts)
      .set({ leaseUntil: sql`clock_timestamp() + make_interval(secs => ${input.leaseMs / 1000})` })
      .where(and(eq(slackPosts.id, input.post.id), leaseIs(input.post.lease)))
      .returning(claimedColumns);
    if (!renewed) return { status: "lease_lost" };
    const updated = await tx
      .update(slackReplyClaims)
      .set({
        recoveryCursor: input.cursor,
        // Capture `recovery_started_after_deletion` on page-1 cursor creation and keep it unchanged
        // across subsequent cursor checkpoints so a scan that started while live never turns into
        // a deletion-triggered scan if the comment is deleted between pages.
        recoveryStartedAfterDeletion: sql`CASE
          WHEN ${slackReplyClaims.recoveryCursor} IS NULL THEN ${startedAfterDeletion}
          ELSE ${slackReplyClaims.recoveryStartedAfterDeletion}
        END`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(expectedClaimMatches(input.claimId, input.expected))
      .returning({ id: slackReplyClaims.id });
    return { status: updated.length > 0 ? "updated" : "stale", post: renewed };
  });
}

/** Atomically verifies/renews the post lease and clears an expired pagination cursor without charging a miss. */
export async function clearSlackReplyRecoveryCursor(
  db: Db,
  input: {
    post: ClaimedSlackPost;
    leaseMs: number;
    claimId: string;
    expected: SlackReplyClaimExpectation;
  },
): Promise<SlackReplyRecoveryWriteResult> {
  return db.transaction(async (tx) => {
    const [renewed] = await tx
      .update(slackPosts)
      .set({ leaseUntil: sql`clock_timestamp() + make_interval(secs => ${input.leaseMs / 1000})` })
      .where(and(eq(slackPosts.id, input.post.id), leaseIs(input.post.lease)))
      .returning(claimedColumns);
    if (!renewed) return { status: "lease_lost" };
    const updated = await tx
      .update(slackReplyClaims)
      .set({
        recoveryCursor: null,
        recoveryStartedAfterDeletion: false,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(expectedClaimMatches(input.claimId, input.expected))
      .returning({ id: slackReplyClaims.id });
    return { status: updated.length > 0 ? "updated" : "stale", post: renewed };
  });
}

/**
 * Atomically verifies/renews the post lease and records a bounded reconciliation sweep miss on an
 * `unconfirmed` or `recovery_failed` claim, verifying the observed state/attempts so a stale
 * worker cannot double-increment attempt 5 -> 6 or skip a deletion-triggered recovery pass.
 */
export async function recordSlackReplyRecoveryMiss(
  db: Db,
  input: {
    post: ClaimedSlackPost;
    leaseMs: number;
    claimId: string;
    expected: SlackReplyClaimExpectation;
    /** Whether the comment/item was ALREADY deleted before this recovery scan started. */
    startedAfterDeletion?: boolean;
  },
): Promise<SlackReplyRecoveryWriteResult> {
  const startedAfterDeletion = Boolean(input.startedAfterDeletion);
  return db.transaction(async (tx) => {
    const [renewed] = await tx
      .update(slackPosts)
      .set({ leaseUntil: sql`clock_timestamp() + make_interval(secs => ${input.leaseMs / 1000})` })
      .where(and(eq(slackPosts.id, input.post.id), leaseIs(input.post.lease)))
      .returning(claimedColumns);
    if (!renewed) return { status: "lease_lost" };
    const updated = await tx
      .update(slackReplyClaims)
      .set({
        recoveryAttempts: sql`${slackReplyClaims.recoveryAttempts} + 1`,
        deletionRetryDone: sql`${slackReplyClaims.deletionRetryDone} OR (
          ${startedAfterDeletion}
          AND (
            ${slackReplyClaims.state} = 'recovery_failed'
            OR ${slackReplyClaims.recoveryAttempts} >= ${MAX_SLACK_REPLY_RECOVERY_ATTEMPTS}
          )
        )`,
        recoveryCursor: null,
        recoveryStartedAfterDeletion: false,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          expectedClaimMatches(input.claimId, input.expected),
          or(eq(slackReplyClaims.state, "unconfirmed"), eq(slackReplyClaims.state, "recovery_failed")),
        ),
      )
      .returning({ id: slackReplyClaims.id });
    return { status: updated.length > 0 ? "updated" : "stale", post: renewed };
  });
}

/** Returns every Slack reply timestamp already recorded (primary or duplicate) for `postId`. */
export async function knownSlackReplyTimestamps(db: Db, postId: string): Promise<Set<string>> {
  const [primaries, duplicates] = await Promise.all([
    db
      .select({ messageTs: slackCommentMessages.messageTs })
      .from(slackCommentMessages)
      .where(eq(slackCommentMessages.postId, postId)),
    db
      .select({ messageTs: slackDuplicateRedactions.messageTs })
      .from(slackDuplicateRedactions)
      .where(eq(slackDuplicateRedactions.postId, postId)),
  ]);
  return new Set([...primaries.map((r) => r.messageTs), ...duplicates.map((r) => r.messageTs)]);
}

/**
 * Atomically verifies/renews the post lease, marks a reply claim `unconfirmed` (eligible for
 * bounded reconciliation sweeps) or `recovery_failed` (configuration/permission refusal such as
 * `missing_scope` or permanent channel refusal), advances `notified_through`, and audits
 * `slack.notify` denied.
 *
 * When `terminalFailure` is true:
 * - `repairable: true` (e.g. `missing_scope`, `invalid_auth`): pauses without spinning on a
 *   5-minute cooldown up to 10 attempts AND tracks `deletion_retry_done` independently so a later
 *   credential repair + comment deletion still triggers recovery even after all 10 cooldown tries!
 * - `repairable: false` (e.g. `channel_not_found`, `is_archived`, `method_not_supported_for_channel_type`):
 *   exhausts the retry budget (`MAX_SLACK_REPLY_FAILED_RECOVERY_ATTEMPTS + 1`) and marks
 *   `deletion_retry_done = true` while keeping any unresolved full-text claim in `slackRepliesGivenUp`.
 */
export async function markSlackReplyClaimUnconfirmed(
  db: Db,
  input: {
    claimId: string;
    post: ClaimedSlackPost;
    leaseMs: number;
    through: number;
    audit: AuditInput;
    expected: SlackReplyClaimExpectation;
    terminalFailure?: boolean;
    repairable?: boolean;
    /** Whether the comment/item was ALREADY deleted before this recovery scan started. */
    startedAfterDeletion?: boolean;
  },
): Promise<SlackReplyRecoveryWriteResult> {
  const startedAfterDeletion = Boolean(input.startedAfterDeletion);
  const nextState = input.terminalFailure ? "recovery_failed" : "unconfirmed";
  const allowedFrom = input.terminalFailure
    ? or(
        eq(slackReplyClaims.state, "sending"),
        eq(slackReplyClaims.state, "unconfirmed"),
        eq(slackReplyClaims.state, "recovery_failed"),
      )
    : eq(slackReplyClaims.state, "sending");
  const nextAttemptsSql = input.terminalFailure
    ? input.repairable
      ? startedAfterDeletion
        ? sql`${MAX_SLACK_REPLY_FAILED_RECOVERY_ATTEMPTS + 1}`
        : sql`CASE
            WHEN ${slackReplyClaims.state} = 'recovery_failed' THEN LEAST(${slackReplyClaims.recoveryAttempts} + 1, ${MAX_SLACK_REPLY_FAILED_RECOVERY_ATTEMPTS})
            ELSE 1
          END`
      : sql`${MAX_SLACK_REPLY_FAILED_RECOVERY_ATTEMPTS + 2}`
    : sql`${slackReplyClaims.recoveryAttempts} + 1`;
  // Repairable refusals (`not_in_channel`, `missing_scope`, `invalid_auth`, etc.) NEVER consume
  // `deletion_retry_done` — even when the scan started after deletion — because channel membership
  // or permissions may be restored later. Instead, post-deletion repairable refusals move to
  // `recovery_attempts = MAX + 1` (5-minute cooldown) until a completed scan (`recordSlackReplyRecoveryMiss`)
  // or a non-repairable permanent refusal (`repairable: false`) consumes `deletion_retry_done`.
  const nextDeletionRetryDoneSql = input.terminalFailure
    ? input.repairable
      ? sql`${slackReplyClaims.deletionRetryDone}`
      : sql`true`
    : sql`${slackReplyClaims.deletionRetryDone}`;
  return db.transaction(async (tx) => {
    // Lock/renew `slack_posts` BEFORE updating `slack_reply_claims` (`slack_posts` -> `slack_reply_claims`)
    // and verify the caller still owns the post lease.
    const [renewed] = await tx
      .update(slackPosts)
      .set({ leaseUntil: sql`clock_timestamp() + make_interval(secs => ${input.leaseMs / 1000})` })
      .where(and(eq(slackPosts.id, input.post.id), leaseIs(input.post.lease)))
      .returning(claimedColumns);
    if (!renewed) return { status: "lease_lost" };
    const updated = await tx
      .update(slackReplyClaims)
      .set({
        state: nextState,
        recoveryAttempts: nextAttemptsSql,
        deletionRetryDone: nextDeletionRetryDoneSql,
        recoveryCursor: null,
        recoveryStartedAfterDeletion: false,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(and(expectedClaimMatches(input.claimId, input.expected), allowedFrom))
      .returning({ id: slackReplyClaims.id });
    if (updated.length === 0) return { status: "stale", post: renewed };
    const [advanced] = await tx
      .update(slackPosts)
      .set({ notifiedThrough: sql`GREATEST(${slackPosts.notifiedThrough}, ${input.through})` })
      .where(eq(slackPosts.id, input.post.id))
      .returning(claimedColumns);
    await writeAudit(tx, input.audit);
    return { status: "updated", post: advanced ?? renewed };
  });
}

export async function advanceSlackPost(
  db: Db,
  post: SlackPostRow,
  through: number,
  reply?: { commentId: string; commentNumber: number; messageTs: string; withText: boolean },
  postSendAudience?: { input: CheckItemAudienceInput; isPublic: boolean; forceRedact?: boolean },
): Promise<{ duplicateOf: string | null; recordedId: string | null; audienceLost: boolean }> {
  return db.transaction(async (tx) => {
    let audienceLost = Boolean(reply?.withText && postSendAudience?.forceRedact);
    if (reply?.withText && postSendAudience && !audienceLost) {
      if (postSendAudience.input.slackMembers) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`oidc-signin:${postSendAudience.input.orgId}`}::text, 0))`,
        );
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`slack-bind:${postSendAudience.input.orgId}:${postSendAudience.input.slackMembers.slackTeamId}`}::text, 0))`,
        );
      }
      const [liveItem] = await tx
        .select({ id: items.id })
        .from(items)
        .where(and(eq(items.id, post.itemId), eq(items.orgId, post.orgId), isNull(items.deletedAt)))
        .for("share");
      if (!liveItem) {
        audienceLost = true;
      } else {
        const recheck = await checkItemAudienceTx(tx, postSendAudience.input);
        audienceLost =
          !recheck.found ||
          recheck.item.dataClass !== "working" ||
          !recheck.everyoneCanView ||
          Boolean(recheck.unverifiedMember) ||
          (postSendAudience.isPublic && !recheck.openToOrganisation);
      }
    }
    // Lock and advance `slack_posts` BEFORE deleting `slack_reply_claims` so `claimSlackReply`,
    // `advanceSlackPost`, and `markSlackReplyClaimUnconfirmed` all acquire locks in the exact same
    // canonical order (`items` -> `slack_posts` -> `slack_reply_claims`).
    await tx
      .update(slackPosts)
      .set({ notifiedThrough: sql`GREATEST(${slackPosts.notifiedThrough}, ${through})` })
      .where(eq(slackPosts.id, post.id));
    let duplicateOf: string | null = null;
    let recordedId: string | null = null;
    if (reply) {
      const inserted = await tx
        .insert(slackCommentMessages)
        .values({
          id: newId("slackCommentMessage"),
          orgId: post.orgId,
          postId: post.id,
          ...reply,
          ...(reply.withText && audienceLost ? { redactRequestedAt: sql`clock_timestamp()` } : {}),
        })
        .onConflictDoNothing({ target: [slackCommentMessages.postId, slackCommentMessages.commentId] })
        .returning({ id: slackCommentMessages.id });
      if (inserted.length > 0) {
        recordedId = inserted[0]?.id ?? null;
      } else {
        const [existing] = await tx
          .select({ id: slackCommentMessages.id, messageTs: slackCommentMessages.messageTs })
          .from(slackCommentMessages)
          .where(
            and(
              eq(slackCommentMessages.postId, post.id),
              eq(slackCommentMessages.commentId, reply.commentId),
            ),
          );
        if (existing) {
          if (existing.messageTs !== reply.messageTs) {
            duplicateOf = existing.messageTs;
            // Durably record a redaction request for any duplicate reply that carried comment text
            // in `slack_duplicate_redactions` (keeping `slack_comment_messages_post_comment_unique`
            // intact for rolling upgrades) so transient Slack errors (429/5xx) are retried by the sweep.
            if (reply.withText) {
              const dupInserted = await tx
                .insert(slackDuplicateRedactions)
                .values({
                  id: newId("slackDuplicateRedaction"),
                  orgId: post.orgId,
                  postId: post.id,
                  commentId: reply.commentId,
                  commentNumber: reply.commentNumber,
                  messageTs: reply.messageTs,
                  duplicateOf: existing.messageTs,
                })
                .onConflictDoNothing({
                  target: [slackDuplicateRedactions.postId, slackDuplicateRedactions.messageTs],
                })
                .returning({ id: slackDuplicateRedactions.id });
              recordedId = dupInserted[0]?.id ?? null;
            }
          } else {
            recordedId = existing.id;
            if (reply.withText && audienceLost) {
              await tx
                .update(slackCommentMessages)
                .set({
                  redactRequestedAt: sql`COALESCE(${slackCommentMessages.redactRequestedAt}, clock_timestamp())`,
                })
                .where(eq(slackCommentMessages.id, existing.id));
            }
          }
        }
      }
      await tx
        .delete(slackReplyClaims)
        .where(and(eq(slackReplyClaims.postId, post.id), eq(slackReplyClaims.commentId, reply.commentId)));
    }
    return { duplicateOf, recordedId, audienceLost };
  });
}

/** Replies of this post that carried text and must now be replaced (primary + duplicate redactions). */
export async function slackRepliesToRedact(
  db: Db,
  postId: string,
): Promise<
  {
    id: string;
    messageTs: string;
    commentNumber: number;
    duplicateOf: string | null;
    isDuplicate: boolean;
    audienceRevoked: boolean;
  }[]
> {
  const [primaries, duplicates] = await Promise.all([
    db
      .select({
        id: slackCommentMessages.id,
        messageTs: slackCommentMessages.messageTs,
        commentNumber: slackCommentMessages.commentNumber,
        audienceRevoked: sql<boolean>`${slackCommentMessages.redactRequestedAt} IS NOT NULL
          AND EXISTS (SELECT 1 FROM ${comments} c JOIN ${items} i ON i.id = c.item_id
            WHERE c.id = ${slackCommentMessages.commentId} AND c.body IS NOT NULL AND i.deleted_at IS NULL)`,
      })
      .from(slackCommentMessages)
      .where(and(eq(slackCommentMessages.postId, postId), needsRedaction))
      .orderBy(asc(slackCommentMessages.commentNumber), asc(slackCommentMessages.createdAt))
      .limit(50),
    db
      .select({
        id: slackDuplicateRedactions.id,
        messageTs: slackDuplicateRedactions.messageTs,
        commentNumber: slackDuplicateRedactions.commentNumber,
        duplicateOf: slackDuplicateRedactions.duplicateOf,
      })
      .from(slackDuplicateRedactions)
      .where(and(eq(slackDuplicateRedactions.postId, postId), isNull(slackDuplicateRedactions.redactedAt)))
      .orderBy(asc(slackDuplicateRedactions.commentNumber), asc(slackDuplicateRedactions.createdAt))
      .limit(50),
  ]);
  return [
    ...primaries.map((r) => ({ ...r, duplicateOf: null as string | null, isDuplicate: false })),
    ...duplicates.map((r) => ({ ...r, isDuplicate: true, audienceRevoked: false })),
  ]
    .sort((a, b) => a.commentNumber - b.commentNumber)
    .slice(0, 50);
}

export async function markSlackReplyRedacted(db: Db, id: string): Promise<void> {
  await db
    .update(slackCommentMessages)
    .set({ redactedAt: sql`now()` })
    .where(and(eq(slackCommentMessages.id, id), isNull(slackCommentMessages.redactedAt)));
}

/**
 * Atomically marks a reply redaction row (primary or duplicate) as terminal (`redacted_at`) AND
 * records its `slack.redact` audit receipt in ONE single transaction so a crash can never leave
 * a permanently refused reply excluded from retry while missing from `slack:given-up`.
 */
export async function completeSlackReplyRedaction(
  db: Db,
  input: { id: string | null; isDuplicate?: boolean; audit: AuditInput },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (input.id) {
      const table = input.isDuplicate ? slackDuplicateRedactions : slackCommentMessages;
      const updated = await tx
        .update(table)
        .set({ redactedAt: sql`clock_timestamp()` })
        .where(and(eq(table.id, input.id), isNull(table.redactedAt)))
        .returning({ id: table.id });
      if (updated.length === 0) return false;
    }
    await writeAudit(tx, input.audit);
    return true;
  });
}

/** Primary replies recorded for a post (tests and the live check). */
export async function listSlackReplies(db: Db, postId: string) {
  return db
    .select()
    .from(slackCommentMessages)
    .where(eq(slackCommentMessages.postId, postId))
    .orderBy(asc(slackCommentMessages.commentNumber));
}

/** Posts that still hold a lease (tests). */
export async function leasedSlackPosts(db: Db): Promise<string[]> {
  const rows = await db
    .select({ id: slackPosts.id })
    .from(slackPosts)
    .where(isNotNull(slackPosts.leaseUntil));
  return rows.map((r) => r.id);
}

export interface SlackReplyGivenUp {
  at: Date;
  itemId: string | null;
  /** Slack's conversation id and the message's `ts`: together they name the message. */
  channelId: string | null;
  messageTs: string | null;
  /** Slack's error code (or `recovery_failed` / `reply_unconfirmed` for unresolved full-text claims). */
  reason: string | null;
  /** Parent thread `ts` when `messageTs` is unknown (unresolved full-text claim). */
  threadTs?: string | null;
}

/**
 * Replies the hub could not replace or reconcile (S11), newest first:
 * - denied `slack.redact` audit rows (known reply `ts` Slack refused to edit),
 * - unresolved full-text `slack_reply_claims` in `unconfirmed` or `recovery_failed` state, and
 * - aged unleased full-text `sending` claims (stuck across repeated 429s or outages without an
 *   active delivery lease) so `slack:given-up` never misses a potentially stranded deleted comment.
 */
export async function slackRepliesGivenUp(
  db: Db,
  limit = 200,
  opts?: { sendingMinAgeSeconds?: number },
): Promise<SlackReplyGivenUp[]> {
  const sendingMinAgeSeconds = Math.max(0, opts?.sendingMinAgeSeconds ?? 120);
  const [deniedRedactions, unresolvedClaims] = await Promise.all([
    db
      .select({
        at: auditEvents.at,
        itemId: auditEvents.itemId,
        channelId: sql<string | null>`${auditEvents.detail}->>'slack_channel'`,
        messageTs: sql<string | null>`${auditEvents.detail}->>'slack_ts'`,
        reason: auditEvents.reason,
      })
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "slack.redact"), eq(auditEvents.outcome, "denied")))
      .orderBy(desc(auditEvents.at), desc(auditEvents.id))
      .limit(limit),
    db
      .select({
        at: slackReplyClaims.updatedAt,
        itemId: slackPosts.itemId,
        channelId: slackPosts.channelId,
        threadTs: slackPosts.messageTs,
        state: slackReplyClaims.state,
      })
      .from(slackReplyClaims)
      .innerJoin(slackPosts, eq(slackPosts.id, slackReplyClaims.postId))
      .where(
        and(
          eq(slackReplyClaims.withText, true),
          or(
            eq(slackReplyClaims.state, "unconfirmed"),
            eq(slackReplyClaims.state, "recovery_failed"),
            and(
              eq(slackReplyClaims.state, "sending"),
              or(isNull(slackPosts.leaseUntil), lt(slackPosts.leaseUntil, sql`clock_timestamp()`)),
              sql`${slackReplyClaims.createdAt} <= clock_timestamp() - make_interval(secs => ${sendingMinAgeSeconds})`,
            ),
          ),
        ),
      )
      .orderBy(desc(slackReplyClaims.updatedAt), desc(slackReplyClaims.id))
      .limit(limit),
  ]);
  const combined: SlackReplyGivenUp[] = [
    ...deniedRedactions,
    ...unresolvedClaims.map((r) => ({
      at: r.at,
      itemId: r.itemId,
      channelId: r.channelId,
      messageTs: null,
      threadTs: r.threadTs,
      reason:
        r.state === "recovery_failed"
          ? "recovery_failed"
          : r.state === "sending"
            ? "reply_unconfirmed_sending"
            : "reply_unconfirmed",
    })),
  ];
  combined.sort((a, b) => b.at.getTime() - a.at.getTime());
  return combined.slice(0, limit);
}

/**
 * The audit rows of piece 2. `slack.post`: a post asked for, allowed or denied with a reason.
 * `slack.notify`: one thread reply sent (detail: comment number, whether it carried text).
 * `slack.redact`: a reply replaced because its comment or item was deleted. Details hold Slack
 * ids, numbers and flags, never a title or comment text.
 */
export async function auditSlack(
  db: Db,
  input: Omit<AuditInput, "action"> & {
    action: "slack.post" | "slack.notify" | "slack.redact" | "slack.ingest";
  },
): Promise<void> {
  await writeAudit(db, input);
}
