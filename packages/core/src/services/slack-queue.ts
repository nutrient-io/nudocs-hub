// Durable queue for acknowledged Slack inbound thread replies (migrations 0044 & 0045).
// Persists accepted replies before HTTP 200 is returned to Slack so a process restart during a
// 429 cooldown or transient DB outage never drops a reply; deduplication by
// `(org_id, channel_id, message_ts)` prevents duplicate comments across restarts and replicas.
// Each queued row records `item_id` (NOT NULL) after verifying live item status under
// `items FOR SHARE` and snapshots the Slack user's Hub binding (`accepted_user_id` /
// `accepted_binding_mode`) at acceptance time so manual deletion, retention purge, and
// mid-outage Slack identity rebinding all behave safely.

import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { RANK, resolveActor, roleFromRank } from "../access.js";
import { actorFields, writeAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import {
  grants,
  items,
  slackCommentMessages,
  slackInboundMessages,
  slackInboundQueue,
  slackInboundReceipts,
  slackPosts,
  slackRevokedIdentities,
  slackUserBindings,
  users,
} from "../db/schema.js";
import { loadItemWithRank } from "./common.js";

export type AcceptedSlackBindingMode = "bound" | "unbound" | "legacy_unverified";

export interface QueuedSlackInboundReply {
  id: string;
  orgId: string;
  itemId: string;
  slackTeamId: string | null;
  channelId: string;
  threadTs: string;
  messageTs: string;
  slackUserId: string;
  acceptedUserId: string | null;
  acceptedBindingMode: AcceptedSlackBindingMode | null;
  deferredAuthUserIds: string[] | null;
  bodyText: string;
  eventId: string | null;
  attempts: number;
  nextAttemptAt: Date;
  createdAt: Date;
}

/**
 * Atomically records a body-free terminal denial receipt in `slack_inbound_receipts` alongside
 * its `slack.ingest` denied audit row so redelivery to any replica cannot re-enqueue or overturn
 * the denial.
 */
export async function recordSlackInboundDenialReceipt(
  db: Db,
  input: {
    orgId: string;
    itemId?: string | null;
    channelId: string;
    messageTs: string;
    slackUserId: string;
    reason: string;
    queueLease?: { id: string; leaseId: string; now?: Date };
  },
): Promise<"recorded" | "duplicate" | "lease_lost"> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`slack-msg:${input.orgId}:${input.channelId}:${input.messageTs}`}::text, 0))`,
    );
    if (input.queueLease) {
      const leaseNow = input.queueLease.now ?? new Date();
      const [owned] = await tx
        .select({ id: slackInboundQueue.id })
        .from(slackInboundQueue)
        .where(
          and(
            eq(slackInboundQueue.id, input.queueLease.id),
            eq(slackInboundQueue.leaseId, input.queueLease.leaseId),
            gt(slackInboundQueue.leaseUntil, leaseNow),
          ),
        )
        .for("update");
      if (!owned) return "lease_lost";
    } else {
      const [alreadyQueued] = await tx
        .select({ id: slackInboundQueue.id })
        .from(slackInboundQueue)
        .where(
          and(
            eq(slackInboundQueue.orgId, input.orgId),
            eq(slackInboundQueue.channelId, input.channelId),
            eq(slackInboundQueue.messageTs, input.messageTs),
          ),
        );
      if (alreadyQueued) {
        // Another replica already accepted and queued this message while this webhook delivery was
        // checking fallback identity. Never write a terminal denial or delete the queued row
        // without owning its lease; let the leased worker decide the outcome.
        return "duplicate";
      }
    }
    const deleteQueuedRow = async (): Promise<void> => {
      if (!input.queueLease) return;
      await tx
        .delete(slackInboundQueue)
        .where(
          and(
            eq(slackInboundQueue.id, input.queueLease.id),
            eq(slackInboundQueue.leaseId, input.queueLease.leaseId),
          ),
        );
    };
    const [alreadyIngested] = await tx
      .select({ id: slackInboundMessages.id })
      .from(slackInboundMessages)
      .where(
        and(
          eq(slackInboundMessages.orgId, input.orgId),
          eq(slackInboundMessages.channelId, input.channelId),
          eq(slackInboundMessages.messageTs, input.messageTs),
        ),
      );
    if (alreadyIngested) {
      await deleteQueuedRow();
      return "duplicate";
    }
    const inserted = await tx
      .insert(slackInboundReceipts)
      .values({
        orgId: input.orgId,
        channelId: input.channelId,
        messageTs: input.messageTs,
        reason: input.reason,
        deferredAuthUserIds: null,
      })
      .onConflictDoUpdate({
        target: [slackInboundReceipts.orgId, slackInboundReceipts.channelId, slackInboundReceipts.messageTs],
        set: { reason: input.reason, deferredAuthUserIds: null, createdAt: sql`now()` },
        setWhere: eq(slackInboundReceipts.reason, "pending_unbound"),
      })
      .returning({ messageTs: slackInboundReceipts.messageTs });
    await deleteQueuedRow();
    if (inserted.length === 0) return "duplicate";
    await writeAudit(tx, {
      orgId: input.orgId,
      action: "slack.ingest",
      ...(input.itemId ? { itemId: input.itemId } : {}),
      outcome: "denied",
      reason: input.reason,
      detail: {
        slack_channel: input.channelId,
        slack_ts: input.messageTs,
        slack_user: input.slackUserId,
      },
    });
    return "recorded";
  });
}

export async function enqueueSlackInboundReply(
  db: Db,
  input: {
    orgId: string;
    slackTeamId?: string | null;
    channelId: string;
    threadTs: string;
    messageTs: string;
    slackUserId: string;
    bodyText: string;
    eventId?: string | null;
    now?: Date;
    /** When true (`AUTH_MODE=oidc`), unbound users never use email fallback so no profile lookup is needed. */
    requireBinding?: boolean;
    /** Active OIDC issuer required for bound users (when `AUTH_MODE=oidc`). */
    expectedOidcIssuer?: string | null;
    /** Live email-domain allowlist check for bound/fallback users. */
    isEmailAllowed?: (email: string) => boolean;
    /**
     * Verified Slack profile email captured at webhook acceptance for an unbound sender when
     * `requireBinding` is false (Cloudflare Access / dev email-fallback mode). When omitted for an
     * unbound non-revoked sender while `requireBinding` is false, returns `needsFallbackIdentity: true`
     * without inserting so the caller can verify the sender's email before acknowledging HTTP 200.
     */
    acceptedFallbackEmail?: string | null;
    /**
     * When true (used ONLY when `requireBinding` is false and live `users.info` failed during
     * webhook admission), durably enqueue the unbound reply with `acceptedUserId: null` so
     * Slack's finite webhook retry window never drops the reply; the background worker MUST verify
     * temporally valid Slack profile evidence (`user.updated <= messageTs` and pre-existing user)
     * before attributing it.
     */
    deferFallbackIdentity?: boolean;
    /** Optional initial retry timestamp (e.g. honoring `Retry-After` from a 429 during admission). */
    initialNextAttemptAt?: Date;
  },
): Promise<{
  id: string | null;
  itemId: string | null;
  acceptedUserId: string | null;
  acceptedBindingMode: AcceptedSlackBindingMode | null;
  inserted: boolean;
  tracked: boolean;
  needsFallbackIdentity: boolean;
}> {
  const id = randomUUID();
  const nextAttemptAt = input.initialNextAttemptAt ?? input.now ?? new Date();
  return db.transaction(async (tx) => {
    // Canonical lock order matching `ingestSlackThreadReply`:
    // `oidc-signin:<org>` (shared) -> `slack-bind:<org>:<team>` (shared) -> `items FOR SHARE`.
    if (input.slackTeamId) {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`oidc-signin:${input.orgId}`}::text, 0))`,
      );
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`slack-bind:${input.orgId}:${input.slackTeamId}`}::text, 0))`,
      );
    }
    // Serialize receipt/queue/ingestion decisions per `(org, channel, message_ts)` so concurrent
    // webhook deliveries produce at most one receipt or queue row and at most one denial audit.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`slack-msg:${input.orgId}:${input.channelId}:${input.messageTs}`}::text, 0))`,
    );

    const [post] = await tx
      .select({ id: slackPosts.id, itemId: slackPosts.itemId })
      .from(slackPosts)
      .where(
        and(
          eq(slackPosts.orgId, input.orgId),
          eq(slackPosts.channelId, input.channelId),
          eq(slackPosts.messageTs, input.threadTs),
        ),
      );
    if (!post) {
      return {
        id: null,
        itemId: null,
        acceptedUserId: null,
        acceptedBindingMode: null,
        inserted: false,
        tracked: false,
        needsFallbackIdentity: false,
      };
    }

    // Lock the item row `FOR SHARE` to serialize against concurrent `deleteItem` / retention purge
    // (`items FOR UPDATE`) so pending reply bodies are never inserted after an item is deleted.
    const [item] = await tx
      .select({
        id: items.id,
        ownerUserId: items.ownerUserId,
        deletedAt: items.deletedAt,
        dataClass: items.dataClass,
        linkMode: items.linkMode,
        linkRole: items.linkRole,
      })
      .from(items)
      .where(and(eq(items.orgId, input.orgId), eq(items.id, post.itemId)))
      .for("share");
    if (!item || item.deletedAt !== null) {
      return {
        id: null,
        itemId: null,
        acceptedUserId: null,
        acceptedBindingMode: null,
        inserted: false,
        tracked: false,
        needsFallbackIdentity: false,
      };
    }

    // Ignore outbound echoes of Hub's own posted replies before checking or recording receipts.
    const [existingOutbound] = await tx
      .select({ id: slackCommentMessages.id })
      .from(slackCommentMessages)
      .where(
        and(eq(slackCommentMessages.postId, post.id), eq(slackCommentMessages.messageTs, input.messageTs)),
      );
    if (existingOutbound) {
      return {
        id: null,
        itemId: item.id,
        acceptedUserId: null,
        acceptedBindingMode: null,
        inserted: false,
        tracked: false,
        needsFallbackIdentity: false,
      };
    }

    // Consult durable receipts (both successful comment imports and body-free terminal denials)
    // atomically so redelivery to another replica can never re-snapshot and overturn a denial.
    const [existingInbound] = await tx
      .select({ id: slackInboundMessages.id })
      .from(slackInboundMessages)
      .where(
        and(
          eq(slackInboundMessages.orgId, input.orgId),
          eq(slackInboundMessages.channelId, input.channelId),
          eq(slackInboundMessages.messageTs, input.messageTs),
        ),
      );
    if (existingInbound) {
      return {
        id: null,
        itemId: item.id,
        acceptedUserId: null,
        acceptedBindingMode: null,
        inserted: false,
        tracked: false,
        needsFallbackIdentity: false,
      };
    }
    const [existingReceipt] = await tx
      .select({
        reason: slackInboundReceipts.reason,
        deferredAuthUserIds: slackInboundReceipts.deferredAuthUserIds,
      })
      .from(slackInboundReceipts)
      .where(
        and(
          eq(slackInboundReceipts.orgId, input.orgId),
          eq(slackInboundReceipts.channelId, input.channelId),
          eq(slackInboundReceipts.messageTs, input.messageTs),
        ),
      );
    const sawPendingUnbound = existingReceipt?.reason === "pending_unbound";
    const firstObservationAuthUserIds = sawPendingUnbound ? existingReceipt.deferredAuthUserIds : null;
    if (existingReceipt && !sawPendingUnbound) {
      return {
        id: null,
        itemId: item.id,
        acceptedUserId: null,
        acceptedBindingMode: null,
        inserted: false,
        tracked: false,
        needsFallbackIdentity: false,
      };
    }

    // If this message is already queued in flight, return its existing snapshot without calling Slack.
    const [alreadyQueued] = await tx
      .select({
        id: slackInboundQueue.id,
        acceptedUserId: slackInboundQueue.acceptedUserId,
        acceptedBindingMode: slackInboundQueue.acceptedBindingMode,
      })
      .from(slackInboundQueue)
      .where(
        and(
          eq(slackInboundQueue.orgId, input.orgId),
          eq(slackInboundQueue.channelId, input.channelId),
          eq(slackInboundQueue.messageTs, input.messageTs),
        ),
      );
    if (alreadyQueued) {
      return {
        id: alreadyQueued.id,
        itemId: item.id,
        acceptedUserId: alreadyQueued.acceptedUserId,
        acceptedBindingMode: parseAcceptedBindingMode(alreadyQueued.acceptedBindingMode),
        inserted: false,
        tracked: true,
        needsFallbackIdentity: false,
      };
    }

    let acceptedUserId: string | null = null;
    let acceptedBindingMode: AcceptedSlackBindingMode = "unbound";
    let deferredAuthUserIds: string[] | null = null;

    const recordAdmissionDenial = async (
      reason:
        | "oidc_unverified"
        | "user_revoked"
        | "domain_not_allowed"
        | "data_class"
        | "no_access"
        | "insufficient_role"
        | "unbound_slack_user"
        | "unknown_user"
        | "slack_binding_changed",
      actorInfo?: ReturnType<typeof actorFields>,
      extraDetail?: Record<string, unknown>,
    ) => {
      const insertedReceipt = await tx
        .insert(slackInboundReceipts)
        .values({
          orgId: input.orgId,
          channelId: input.channelId,
          messageTs: input.messageTs,
          reason,
          deferredAuthUserIds: null,
        })
        .onConflictDoUpdate({
          target: [
            slackInboundReceipts.orgId,
            slackInboundReceipts.channelId,
            slackInboundReceipts.messageTs,
          ],
          set: { reason, deferredAuthUserIds: null, createdAt: sql`now()` },
          setWhere: eq(slackInboundReceipts.reason, "pending_unbound"),
        })
        .returning({ messageTs: slackInboundReceipts.messageTs });
      if (insertedReceipt.length > 0) {
        await writeAudit(tx, {
          ...(actorInfo ?? { orgId: input.orgId }),
          action: "slack.ingest",
          itemId: item.id,
          outcome: "denied",
          reason,
          detail: {
            slack_channel: input.channelId,
            slack_ts: input.messageTs,
            slack_user: input.slackUserId,
            ...(extraDetail ?? {}),
          },
        });
      }
      return {
        id: null,
        itemId: item.id,
        acceptedUserId,
        acceptedBindingMode,
        inserted: false,
        tracked: false,
        needsFallbackIdentity: false,
      };
    };

    const computeUnboundFallbackAuthSnapshot = async (): Promise<
      | { ok: true; authUserIds: string[] }
      | { ok: false; reason: "data_class" | "unbound_slack_user" | "insufficient_role" }
    > => {
      if (item.dataClass !== "working") {
        return { ok: false, reason: "data_class" };
      }
      if (!input.slackTeamId) {
        return { ok: false, reason: "unbound_slack_user" };
      }
      const emailAllowed = (e: string) => (input.isEmailAllowed ? input.isEmailAllowed(e) : true);
      let orgHasCommenter =
        item.linkMode === "organisation" && (item.linkRole === "commenter" || item.linkRole === "editor");
      if (!orgHasCommenter) {
        const [orgGrant] = await tx
          .select({ id: grants.id })
          .from(grants)
          .where(
            and(
              eq(grants.itemId, item.id),
              eq(grants.principalType, "org"),
              eq(grants.principalId, input.orgId),
              inArray(grants.role, ["commenter", "editor", "owner"]),
            ),
          )
          .limit(1);
        if (orgGrant) orgHasCommenter = true;
      }
      if (orgHasCommenter) {
        // Require at least one non-OIDC Hub user without a Slack binding record whose email ALSO
        // passes the deployment's `isEmailAllowed` domain policy before storing plaintext or
        // admitting a deferred org-wide fallback.
        const orgFallbackCandidates = await tx
          .select({ id: users.id, email: users.email })
          .from(users)
          .where(
            and(
              eq(users.orgId, input.orgId),
              isNull(users.oidcIssuer),
              sql`NOT EXISTS (
                SELECT 1 FROM ${slackUserBindings} sub
                WHERE sub.org_id = ${input.orgId}
                  AND sub.user_id = ${users.id}
                  AND sub.slack_team_id = ${input.slackTeamId}
              )`,
            ),
          );
        const domainEligible = orgFallbackCandidates.filter((u) => emailAllowed(u.email));
        if (domainEligible.length === 0) {
          return { ok: false, reason: "unbound_slack_user" };
        }
        return { ok: true, authUserIds: domainEligible.map((u) => u.id) };
      }
      const commenterGrants = await tx
        .select({ principalId: grants.principalId })
        .from(grants)
        .where(
          and(
            eq(grants.itemId, item.id),
            eq(grants.principalType, "user"),
            inArray(grants.role, ["commenter", "editor", "owner"]),
          ),
        );
      const candidateUserIds = [...new Set([item.ownerUserId, ...commenterGrants.map((g) => g.principalId)])];
      const eligibleUsers = await tx
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(
          and(
            eq(users.orgId, input.orgId),
            inArray(users.id, candidateUserIds),
            isNull(users.oidcIssuer),
            sql`NOT EXISTS (
              SELECT 1 FROM ${slackUserBindings} sub
              WHERE sub.org_id = ${input.orgId}
                AND sub.user_id = ${users.id}
                AND sub.slack_team_id = ${input.slackTeamId}
            )`,
          ),
        );
      const domainEligible = eligibleUsers.filter((u) => emailAllowed(u.email));
      if (domainEligible.length === 0) {
        return { ok: false, reason: "insufficient_role" };
      }
      return { ok: true, authUserIds: domainEligible.map((u) => u.id) };
    };

    const expectedUnboundAtAdmission =
      sawPendingUnbound || input.deferFallbackIdentity === true || input.acceptedFallbackEmail !== undefined;
    if (input.slackTeamId) {
      const [bound] = await tx
        .select({ userId: slackUserBindings.userId })
        .from(slackUserBindings)
        .where(
          and(
            eq(slackUserBindings.orgId, input.orgId),
            eq(slackUserBindings.slackTeamId, input.slackTeamId),
            eq(slackUserBindings.slackUserId, input.slackUserId),
          ),
        );
      if (bound) {
        // Reject a binding created while `users.info` was in flight after the initial admission
        // check observed this Slack sender was unbound, so a late binding can never silently
        // upgrade a fallback reply into a bound reply and bypass deferred identity checks.
        if (expectedUnboundAtAdmission) {
          return recordAdmissionDenial("slack_binding_changed", undefined, {
            observed_user_id: bound.userId,
          });
        }
        acceptedUserId = bound.userId;
        acceptedBindingMode = "bound";
      } else {
        acceptedBindingMode = "unbound";
        const [revoked] = await tx
          .select({ slackUserId: slackRevokedIdentities.slackUserId })
          .from(slackRevokedIdentities)
          .where(
            and(
              eq(slackRevokedIdentities.orgId, input.orgId),
              eq(slackRevokedIdentities.slackTeamId, input.slackTeamId),
              eq(slackRevokedIdentities.slackUserId, input.slackUserId),
            ),
          );
        // If explicit Slack bindings are required (`AUTH_MODE=oidc`) OR this Slack identity was
        // previously revoked, the reply can NEVER be attributed legitimately (remaining unbound is
        // denied, and becoming bound later is also denied). Record a body-free terminal receipt
        // and audit immediately WITHOUT storing `body_text` in `slack_inbound_queue`!
        if (input.requireBinding === true || revoked) {
          return recordAdmissionDenial("unbound_slack_user");
        }
        if (input.requireBinding === false) {
          if (input.acceptedFallbackEmail === undefined && input.deferFallbackIdentity !== true) {
            if (sawPendingUnbound) {
              // Another replica already persisted first-observation eligibility under `pending_unbound`.
              if (item.dataClass !== "working") {
                return recordAdmissionDenial("data_class");
              }
              return {
                id: null,
                itemId: item.id,
                acceptedUserId: null,
                acceptedBindingMode: null,
                inserted: false,
                tracked: true,
                needsFallbackIdentity: true,
              };
            }
            const firstSnap = await computeUnboundFallbackAuthSnapshot();
            if (!firstSnap.ok) {
              return recordAdmissionDenial(firstSnap.reason, undefined, {
                admission_deferred: true,
                ...(firstSnap.reason === "insufficient_role" ? { required: "commenter" } : {}),
              });
            }
            // Persist a body-free `pending_unbound` sentinel WITH the first-observation commenter
            // eligibility snapshot under the `slack-msg` + `items FOR SHARE` locks so:
            // 1. Any retry to another replica rejects late bindings created mid-lookup, and
            // 2. Grants added while `users.info` is in flight can NEVER authorize this older reply
            //    on either the successful or deferred continuation path.
            await tx
              .insert(slackInboundReceipts)
              .values({
                orgId: input.orgId,
                channelId: input.channelId,
                messageTs: input.messageTs,
                reason: "pending_unbound",
                deferredAuthUserIds: firstSnap.authUserIds,
              })
              .onConflictDoNothing({
                target: [
                  slackInboundReceipts.orgId,
                  slackInboundReceipts.channelId,
                  slackInboundReceipts.messageTs,
                ],
              });
            return {
              id: null,
              itemId: item.id,
              acceptedUserId: null,
              acceptedBindingMode: null,
              inserted: false,
              tracked: true,
              needsFallbackIdentity: true,
            };
          }
          if (input.acceptedFallbackEmail !== undefined) {
            const normalizedEmail = input.acceptedFallbackEmail?.trim().toLowerCase() ?? "";
            let fallbackDenialReason: "unbound_slack_user" | "unknown_user" = "unknown_user";
            if (normalizedEmail) {
              const [byEmail] = await tx
                .select({ id: users.id, oidcIssuer: users.oidcIssuer })
                .from(users)
                .where(and(eq(users.orgId, input.orgId), eq(users.email, normalizedEmail)));
              if (byEmail) {
                if (byEmail.oidcIssuer !== null) {
                  fallbackDenialReason = "unbound_slack_user";
                } else {
                  const [existingUserBinding] = await tx
                    .select({ slackTeamId: slackUserBindings.slackTeamId })
                    .from(slackUserBindings)
                    .where(
                      and(
                        eq(slackUserBindings.orgId, input.orgId),
                        eq(slackUserBindings.userId, byEmail.id),
                        eq(slackUserBindings.slackTeamId, input.slackTeamId),
                      ),
                    );
                  if (existingUserBinding) {
                    fallbackDenialReason = "unbound_slack_user";
                  } else {
                    acceptedUserId = byEmail.id;
                  }
                }
              }
            }
            // When fallback lookup establishes that no eligible Hub identity exists (missing account,
            // OIDC-bound account, or email already bound to another Slack user), write the body-free
            // terminal receipt immediately WITHOUT retaining `body_text` in `slack_inbound_queue`.
            if (acceptedUserId === null) {
              return recordAdmissionDenial(fallbackDenialReason);
            }
          }
        }
      }
    } else {
      // Every row lacking a Slack workspace team ID MUST be stamped `legacy_unverified` (enforced
      // by `slack_inbound_queue_team_or_legacy`) so the configured worker can always claim and
      // quarantine it instead of leaving it permanently unclaimable.
      acceptedUserId = null;
      acceptedBindingMode = "legacy_unverified";
    }

    // Verify live bound-identity eligibility (OIDC binding/issuer, revocation `signed_in_at`, and
    // allowed email domain), item dataClass, and pinned user rank RIGHT AT ADMISSION (under the
    // `oidc-signin` -> `slack-bind` -> `slack-msg` -> `items FOR SHARE` locks) so an ineligible or
    // already-revoked sender's reply is denied immediately with a body-free terminal receipt
    // instead of sitting in `slack_inbound_queue` where a later re-sign-in or role promotion during
    // a `users.info` outage could authorize the old reply.
    if (acceptedUserId !== null) {
      const [pinnedUser] = await tx
        .select({
          id: users.id,
          email: users.email,
          oidcIssuer: users.oidcIssuer,
          oidcSub: users.oidcSub,
          signedInAt: users.signedInAt,
        })
        .from(users)
        .where(and(eq(users.orgId, input.orgId), eq(users.id, acceptedUserId)));
      if (!pinnedUser) {
        return {
          id: null,
          itemId: item.id,
          acceptedUserId: null,
          acceptedBindingMode,
          inserted: false,
          tracked: false,
          needsFallbackIdentity: false,
        };
      }
      if (acceptedBindingMode === "bound") {
        const requiredIssuer =
          typeof input.expectedOidcIssuer === "string" && input.expectedOidcIssuer.length > 0
            ? input.expectedOidcIssuer
            : null;
        if (
          (input.requireBinding === true || requiredIssuer !== null) &&
          (pinnedUser.oidcIssuer === null ||
            pinnedUser.oidcSub === null ||
            (requiredIssuer !== null && pinnedUser.oidcIssuer !== requiredIssuer))
        ) {
          return recordAdmissionDenial("oidc_unverified", {
            orgId: input.orgId,
            actorUserId: pinnedUser.id,
            actorAgentId: null,
          });
        }
        if (
          (pinnedUser.oidcIssuer !== null || input.requireBinding === true || requiredIssuer !== null) &&
          pinnedUser.signedInAt === null
        ) {
          return recordAdmissionDenial("user_revoked", {
            orgId: input.orgId,
            actorUserId: pinnedUser.id,
            actorAgentId: null,
          });
        }
      }
      if (input.isEmailAllowed && !input.isEmailAllowed(pinnedUser.email)) {
        return recordAdmissionDenial("domain_not_allowed", {
          orgId: input.orgId,
          actorUserId: pinnedUser.id,
          actorAgentId: null,
        });
      }
      const actor = await resolveActor(tx, { kind: "user", userId: acceptedUserId });
      const loaded = await loadItemWithRank(tx, actor, item.id, { lock: false });
      if (!loaded) {
        return {
          id: null,
          itemId: null,
          acceptedUserId: null,
          acceptedBindingMode: null,
          inserted: false,
          tracked: false,
          needsFallbackIdentity: false,
        };
      }
      if (loaded.item.dataClass !== "working") {
        return recordAdmissionDenial("data_class", actorFields(actor));
      }
      if (loaded.rank <= RANK.none) {
        return recordAdmissionDenial("no_access", actorFields(actor));
      }
      if (loaded.rank < RANK.commenter) {
        return recordAdmissionDenial("insufficient_role", actorFields(actor), {
          role: roleFromRank(loaded.rank),
          required: "commenter",
        });
      }
      if (acceptedBindingMode === "unbound" && sawPendingUnbound) {
        const hadCommenterAtFirstObservation =
          Array.isArray(firstObservationAuthUserIds) && firstObservationAuthUserIds.includes(acceptedUserId);
        if (!hadCommenterAtFirstObservation) {
          return recordAdmissionDenial("insufficient_role", actorFields(actor), {
            admission_deferred: true,
            required: "commenter",
          });
        }
      }
    } else if (item.dataClass !== "working") {
      return recordAdmissionDenial("data_class");
    } else if (
      acceptedBindingMode === "unbound" &&
      input.deferFallbackIdentity === true &&
      input.slackTeamId
    ) {
      // Snapshot admission-time commenter authorization under the held `items FOR SHARE` lock and
      // intersect with any first-observation `pending_unbound` snapshot so neither a grant added
      // while `users.info` was in flight nor a disallowed email domain can authorize an old reply.
      const currentSnap = await computeUnboundFallbackAuthSnapshot();
      if (!currentSnap.ok) {
        return recordAdmissionDenial(currentSnap.reason, undefined, {
          admission_deferred: true,
          ...(currentSnap.reason === "insufficient_role" ? { required: "commenter" } : {}),
        });
      }
      if (sawPendingUnbound) {
        if (!Array.isArray(firstObservationAuthUserIds)) {
          return recordAdmissionDenial("insufficient_role", undefined, {
            admission_deferred: true,
            required: "commenter",
          });
        }
        const currentSet = new Set(currentSnap.authUserIds);
        const intersected = firstObservationAuthUserIds.filter((uid) => currentSet.has(uid));
        if (intersected.length === 0) {
          return recordAdmissionDenial("insufficient_role", undefined, {
            admission_deferred: true,
            required: "commenter",
          });
        }
        deferredAuthUserIds = intersected;
      } else {
        deferredAuthUserIds = currentSnap.authUserIds;
      }
    }

    if (sawPendingUnbound) {
      await tx
        .delete(slackInboundReceipts)
        .where(
          and(
            eq(slackInboundReceipts.orgId, input.orgId),
            eq(slackInboundReceipts.channelId, input.channelId),
            eq(slackInboundReceipts.messageTs, input.messageTs),
            eq(slackInboundReceipts.reason, "pending_unbound"),
          ),
        );
    }

    const [inserted] = await tx
      .insert(slackInboundQueue)
      .values({
        id,
        orgId: input.orgId,
        itemId: item.id,
        slackTeamId: input.slackTeamId ?? null,
        channelId: input.channelId,
        threadTs: input.threadTs,
        messageTs: input.messageTs,
        slackUserId: input.slackUserId,
        acceptedUserId,
        acceptedBindingMode,
        deferredAuthUserIds,
        bodyText: input.bodyText,
        eventId: input.eventId ?? null,
        attempts: 0,
        nextAttemptAt,
      })
      .onConflictDoNothing({
        target: [slackInboundQueue.orgId, slackInboundQueue.channelId, slackInboundQueue.messageTs],
      })
      .returning({ id: slackInboundQueue.id });
    if (inserted) {
      return {
        id: inserted.id,
        itemId: item.id,
        acceptedUserId,
        acceptedBindingMode,
        inserted: true,
        tracked: true,
        needsFallbackIdentity: false,
      };
    }
    const [existing] = await tx
      .select({
        id: slackInboundQueue.id,
        acceptedUserId: slackInboundQueue.acceptedUserId,
        acceptedBindingMode: slackInboundQueue.acceptedBindingMode,
      })
      .from(slackInboundQueue)
      .where(
        and(
          eq(slackInboundQueue.orgId, input.orgId),
          eq(slackInboundQueue.channelId, input.channelId),
          eq(slackInboundQueue.messageTs, input.messageTs),
        ),
      );
    return {
      id: existing?.id ?? id,
      itemId: item.id,
      acceptedUserId: existing?.acceptedUserId ?? acceptedUserId,
      acceptedBindingMode: existing
        ? parseAcceptedBindingMode(existing.acceptedBindingMode)
        : acceptedBindingMode,
      inserted: false,
      tracked: true,
      needsFallbackIdentity: false,
    };
  });
}

const queuedRowColumns = {
  id: slackInboundQueue.id,
  orgId: slackInboundQueue.orgId,
  itemId: slackInboundQueue.itemId,
  slackTeamId: slackInboundQueue.slackTeamId,
  channelId: slackInboundQueue.channelId,
  threadTs: slackInboundQueue.threadTs,
  messageTs: slackInboundQueue.messageTs,
  slackUserId: slackInboundQueue.slackUserId,
  acceptedUserId: slackInboundQueue.acceptedUserId,
  acceptedBindingMode: slackInboundQueue.acceptedBindingMode,
  deferredAuthUserIds: slackInboundQueue.deferredAuthUserIds,
  bodyText: slackInboundQueue.bodyText,
  eventId: slackInboundQueue.eventId,
  attempts: slackInboundQueue.attempts,
  nextAttemptAt: slackInboundQueue.nextAttemptAt,
  createdAt: slackInboundQueue.createdAt,
};

function parseAcceptedBindingMode(raw: string | null | undefined): AcceptedSlackBindingMode {
  if (raw === "bound" || raw === "unbound" || raw === "legacy_unverified") {
    return raw;
  }
  return "legacy_unverified";
}

function toQueuedReply(row: {
  id: string;
  orgId: string;
  itemId: string;
  slackTeamId: string | null;
  channelId: string;
  threadTs: string;
  messageTs: string;
  slackUserId: string;
  acceptedUserId: string | null;
  acceptedBindingMode: string | null;
  deferredAuthUserIds: string[] | null;
  bodyText: string;
  eventId: string | null;
  attempts: number;
  nextAttemptAt: Date;
  createdAt: Date;
}): QueuedSlackInboundReply {
  return {
    ...row,
    acceptedBindingMode: parseAcceptedBindingMode(row.acceptedBindingMode),
  };
}

function teamScopeClause(slackTeamId: string | undefined) {
  if (!slackTeamId) return undefined;
  return or(
    eq(slackInboundQueue.slackTeamId, slackTeamId),
    and(
      isNull(slackInboundQueue.slackTeamId),
      eq(slackInboundQueue.acceptedBindingMode, "legacy_unverified"),
    ),
  );
}

export async function claimSlackInboundReply(
  db: Db,
  input: { id: string; leaseId: string; slackTeamId?: string; leaseMs?: number; now?: Date },
): Promise<QueuedSlackInboundReply | null> {
  const now = input.now ?? new Date();
  const leaseUntil = new Date(now.getTime() + (input.leaseMs ?? 60_000));
  const teamClause = teamScopeClause(input.slackTeamId);
  return db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(slackInboundQueue)
      .set({ leaseId: input.leaseId, leaseUntil })
      .where(
        and(
          eq(slackInboundQueue.id, input.id),
          ...(teamClause ? [teamClause] : []),
          or(isNull(slackInboundQueue.leaseUntil), lte(slackInboundQueue.leaseUntil, now)),
          lte(slackInboundQueue.nextAttemptAt, now),
        ),
      )
      .returning(queuedRowColumns);
    if (!claimed) return null;
    // If a durable terminal receipt or ingested comment already exists for this message (e.g., an
    // earlier worker crashed between recording the receipt and deleting the queue row), discard
    // the plaintext queue row immediately without calling Slack or rescheduling it.
    const [existingReceipt] = await tx
      .select({ messageTs: slackInboundReceipts.messageTs })
      .from(slackInboundReceipts)
      .where(
        and(
          eq(slackInboundReceipts.orgId, claimed.orgId),
          eq(slackInboundReceipts.channelId, claimed.channelId),
          eq(slackInboundReceipts.messageTs, claimed.messageTs),
          ne(slackInboundReceipts.reason, "pending_unbound"),
        ),
      );
    const [existingMessage] = existingReceipt
      ? [undefined]
      : await tx
          .select({ id: slackInboundMessages.id })
          .from(slackInboundMessages)
          .where(
            and(
              eq(slackInboundMessages.orgId, claimed.orgId),
              eq(slackInboundMessages.channelId, claimed.channelId),
              eq(slackInboundMessages.messageTs, claimed.messageTs),
            ),
          );
    if (existingReceipt || existingMessage) {
      await tx.delete(slackInboundQueue).where(eq(slackInboundQueue.id, claimed.id));
      return null;
    }
    return toQueuedReply(claimed);
  });
}

export async function listPendingSlackInboundReplies(
  db: Db,
  orgId: string,
  opts?: { slackTeamId?: string; limit?: number; now?: Date },
): Promise<QueuedSlackInboundReply[]> {
  const now = opts?.now ?? new Date();
  const teamClause = teamScopeClause(opts?.slackTeamId);
  const rows = await db
    .select(queuedRowColumns)
    .from(slackInboundQueue)
    .where(
      and(
        eq(slackInboundQueue.orgId, orgId),
        ...(teamClause ? [teamClause] : []),
        or(isNull(slackInboundQueue.leaseUntil), lte(slackInboundQueue.leaseUntil, now)),
      ),
    )
    .orderBy(asc(slackInboundQueue.nextAttemptAt), asc(slackInboundQueue.createdAt))
    .limit(opts?.limit ?? 200);
  return rows.map(toQueuedReply);
}

export async function rescheduleSlackInboundReply(
  db: Db,
  input: {
    id: string;
    leaseId?: string;
    attempts: number;
    nextAttemptAt: Date;
    lastError?: string | null;
  },
): Promise<boolean> {
  const where = input.leaseId
    ? and(eq(slackInboundQueue.id, input.id), eq(slackInboundQueue.leaseId, input.leaseId))
    : eq(slackInboundQueue.id, input.id);
  const [updated] = await db
    .update(slackInboundQueue)
    .set({
      attempts: Math.max(0, input.attempts),
      nextAttemptAt: input.nextAttemptAt,
      leaseId: null,
      leaseUntil: null,
      lastError: input.lastError ? input.lastError.slice(0, 500) : null,
    })
    .where(where)
    .returning({ id: slackInboundQueue.id });
  return updated !== undefined;
}

export async function completeSlackInboundReply(db: Db, id: string, leaseId?: string): Promise<boolean> {
  const where = leaseId
    ? and(eq(slackInboundQueue.id, id), eq(slackInboundQueue.leaseId, leaseId))
    : eq(slackInboundQueue.id, id);
  const [deleted] = await db.delete(slackInboundQueue).where(where).returning({ id: slackInboundQueue.id });
  return deleted !== undefined;
}

export async function countPendingSlackInboundReplies(db: Db, orgId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(slackInboundQueue)
    .where(eq(slackInboundQueue.orgId, orgId));
  return row?.n ?? 0;
}
