// The Slack audience rule: may every person in a Slack conversation open this item? The
// hub (apps/hub/src/slack.ts) resolves the conversation's members to Nutrient emails; this
// answers for those emails with the access rule itself (`userRankSql`, the same expression as
// every other check), in one query, so a large channel costs one round trip.
//
// A person with no hub row yet can open an item only through what applies to everyone in the
// organisation (the organisation link, or a grant to the whole organisation): their row is made
// at first sign-in, and nothing else can name them.

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { RANK, userRankSql } from "../access.js";
import { type AuditInput, writeAudit } from "../audit.js";
import type { Db, Executor } from "../db/client.js";
import { items, slackRevokedIdentities, slackUserBindings, users, versions } from "../db/schema.js";
import { InvalidError } from "../errors.js";
import { type ItemRow, itemCurrentVersionJoin, itemMetaColumns, itemOwnerJoin } from "./common.js";

/** What an unfurl may show of an item. Nothing else of the item leaves the hub through Slack. */
export interface SlackItemSummary {
  id: string;
  title: string;
  kind: ItemRow["kind"];
  dataClass: ItemRow["dataClass"];
  ownerName: string;
  versionNumber: number | null;
  updatedAt: Date | null;
}

export type ItemAudienceCheck =
  | { found: false }
  | {
      found: true;
      item: SlackItemSummary;
      /** True when every email given can open the item (viewer or above). */
      everyoneCanView: boolean;
      /** How many of the emails given can open it. */
      viewers: number;
      /**
       * True when anyone in the organisation can open it (the organisation link, or a grant to the
       * whole organisation). A public channel's audience is the workspace, so details go there
       * only with this.
       */
      openToOrganisation: boolean;
      /**
       * True when at least one Slack channel member failed live Slack-binding verification (e.g.
       * missing binding under `requireBinding`, sender binding revoked/reassigned, or email
       * colliding with an OIDC-bound or previously Slack-enrolled account).
       */
      unverifiedMember?: boolean;
      /**
       * Resolved Hub user ID for `slackMembers.posterSlackUserId` from the same atomic snapshot
       * and live binding lock used to decide the audience (null when unresolved or disallowed).
       */
      posterUserId?: string | null;
    };

/** At most this many emails in one check (SLACK_UNFURL_MAX_MEMBERS is capped below it). */
export const MAX_AUDIENCE_EMAILS = 5000;

export interface SlackAudienceMember {
  slackUserId: string;
  email: string;
}

export type CheckItemAudienceInput =
  | {
      orgId: string;
      itemId: string;
      emails: readonly string[];
      userIds?: undefined;
      slackMembers?: undefined;
    }
  | {
      orgId: string;
      itemId: string;
      userIds: readonly string[];
      emails?: undefined;
      slackMembers?: undefined;
    }
  | {
      orgId: string;
      itemId: string;
      slackMembers: {
        slackTeamId: string;
        requireBinding: boolean;
        /** When set (in `AUTH_MODE=oidc`), requires each member's bound user to match this exact issuer. */
        expectedOidcIssuer?: string | null;
        members: readonly SlackAudienceMember[];
        /**
         * Optional non-joined full workspace members who can read a public channel without
         * joining it. Verified for Hub org/OIDC identity eligibility (setting `unverifiedMember`
         * if any fail), while `everyoneCanView` continues to reflect the joined channel members.
         */
        workspaceMembers?: readonly SlackAudienceMember[];
        /** Optional domain policy enforced against each resolved Hub user's current email. */
        isEmailAllowed?: (email: string) => boolean;
        /**
         * Optional direct-post sender check: revalidates the initiating Hub user under the same
         * live binding lock (whether originally matched by explicit binding or email fallback).
         */
        expectedSender?: { userId: string; slackUserId: string; requireExplicitBinding: boolean };
        /**
         * Optional Slack user ID of the link poster (e.g. unfurl actor) whose resolved Hub user
         * ID should be returned from this exact same atomic decision snapshot.
         */
        posterSlackUserId?: string;
      };
      emails?: undefined;
      userIds?: undefined;
    };

export async function checkItemAudience(db: Db, input: CheckItemAudienceInput): Promise<ItemAudienceCheck> {
  if (input.slackMembers !== undefined) {
    return db.transaction((tx) => checkItemAudienceTx(tx, input));
  }
  return checkItemAudienceTx(db, input);
}

/**
 * Transaction-scoped audience check (`tx` may be an existing transaction so credential
 * authorization, audience verification, and claim freshness share one atomic snapshot).
 */
export async function checkItemAudienceTx(
  tx: Executor,
  input: CheckItemAudienceInput,
): Promise<ItemAudienceCheck> {
  const bySlackMembers = input.slackMembers !== undefined;
  const byUserIds = input.userIds !== undefined;
  const uniqueIds = byUserIds ? [...new Set(input.userIds)] : [];
  const emails =
    byUserIds || bySlackMembers ? [] : [...new Set((input.emails ?? []).map((e) => e.trim().toLowerCase()))];
  const slackMembers = bySlackMembers ? input.slackMembers.members : [];
  const workspaceMembers = bySlackMembers ? (input.slackMembers.workspaceMembers ?? []) : [];
  const memberCount = bySlackMembers
    ? slackMembers.length + workspaceMembers.length
    : byUserIds
      ? uniqueIds.length
      : emails.length;
  if (memberCount > MAX_AUDIENCE_EMAILS) throw new InvalidError("audience too large");
  const live = and(eq(items.id, input.itemId), eq(items.orgId, input.orgId), isNull(items.deletedAt));

  if (bySlackMembers) {
    const {
      slackTeamId,
      requireBinding,
      expectedOidcIssuer,
      isEmailAllowed,
      expectedSender,
      posterSlackUserId,
    } = input.slackMembers;
    const requiredIssuer =
      typeof expectedOidcIssuer === "string" && expectedOidcIssuer.length > 0 ? expectedOidcIssuer : null;
    {
      // Serialize live identity and binding lookup against both OIDC revocation and concurrent
      // bind/unbind mutations in canonical lock order (`oidc-signin:<org>` -> `slack-bind:<org>:<team>`).
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`oidc-signin:${input.orgId}`}::text, 0))`,
      );
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`slack-bind:${input.orgId}:${slackTeamId}`}::text, 0))`,
      );

      const uniqueSlackIds = [
        ...new Set(
          [...slackMembers, ...workspaceMembers].map((m) => m.slackUserId).filter((id) => id.length > 0),
        ),
      ];
      if (expectedSender && !uniqueSlackIds.includes(expectedSender.slackUserId)) {
        uniqueSlackIds.push(expectedSender.slackUserId);
      }
      if (posterSlackUserId && !uniqueSlackIds.includes(posterSlackUserId)) {
        uniqueSlackIds.push(posterSlackUserId);
      }
      const liveBindingRows =
        uniqueSlackIds.length === 0
          ? []
          : await tx
              .select({
                slackUserId: slackUserBindings.slackUserId,
                userId: slackUserBindings.userId,
              })
              .from(slackUserBindings)
              .where(
                and(
                  eq(slackUserBindings.orgId, input.orgId),
                  eq(slackUserBindings.slackTeamId, slackTeamId),
                  inArray(slackUserBindings.slackUserId, uniqueSlackIds),
                ),
              );
      const liveBindings = new Map(
        liveBindingRows
          .filter((r): r is { slackUserId: string; userId: string } => r.slackUserId !== null)
          .map((r) => [r.slackUserId, r.userId]),
      );

      const resolvedMembers = slackMembers.map((m) => ({
        slackUserId: m.slackUserId,
        email: m.email.trim().toLowerCase(),
        boundUserId: liveBindings.get(m.slackUserId) ?? null,
      }));
      const resolvedWorkspaceMembers = workspaceMembers.map((m) => ({
        slackUserId: m.slackUserId,
        email: m.email.trim().toLowerCase(),
        boundUserId: liveBindings.get(m.slackUserId) ?? null,
      }));
      const allResolved = [...resolvedMembers, ...resolvedWorkspaceMembers];

      const unboundSlackIds = [
        ...new Set([
          ...allResolved.filter((m) => m.boundUserId === null).map((m) => m.slackUserId),
          ...(expectedSender && !liveBindings.has(expectedSender.slackUserId)
            ? [expectedSender.slackUserId]
            : []),
          ...(posterSlackUserId && !liveBindings.has(posterSlackUserId) ? [posterSlackUserId] : []),
        ]),
      ];
      const revokedRows =
        unboundSlackIds.length === 0
          ? []
          : await tx
              .select({ slackUserId: slackRevokedIdentities.slackUserId })
              .from(slackRevokedIdentities)
              .where(
                and(
                  eq(slackRevokedIdentities.orgId, input.orgId),
                  eq(slackRevokedIdentities.slackTeamId, slackTeamId),
                  inArray(slackRevokedIdentities.slackUserId, unboundSlackIds),
                ),
              );
      const revokedSlackIds = new Set(revokedRows.map((r) => r.slackUserId));

      const boundIds = [
        ...new Set([
          ...allResolved.map((m) => m.boundUserId).filter((id): id is string => typeof id === "string"),
          ...(expectedSender ? [expectedSender.userId] : []),
          ...(posterSlackUserId && liveBindings.has(posterSlackUserId)
            ? [liveBindings.get(posterSlackUserId) as string]
            : []),
        ]),
      ];
      const unboundEmails = requireBinding
        ? []
        : [
            ...new Set(
              allResolved
                .filter((m) => m.boundUserId === null && !revokedSlackIds.has(m.slackUserId))
                .map((m) => m.email),
            ),
          ];

      // Read the item metadata, organisation-level rank, AND every bound + email-matched member's
      // live rank & binding metadata in ONE SINGLE SQL statement (one atomic PostgreSQL MVCC
      // snapshot) so a concurrent grant transfer between a bound member and an email-matched member
      // can never allow both to be counted as simultaneous viewers.
      const ownerUsers = alias(users, "audience_item_owner");
      const memberJoinPred =
        boundIds.length > 0 && unboundEmails.length > 0
          ? or(inArray(users.id, boundIds), inArray(users.email, unboundEmails))
          : boundIds.length > 0
            ? inArray(users.id, boundIds)
            : unboundEmails.length > 0
              ? inArray(users.email, unboundEmails)
              : sql`false`;
      const snapshotRows = await tx
        .select({
          item: items,
          everyoneRank: sql<number>`${userRankSql(null, true)}`.mapWith(Number),
          ownerName: ownerUsers.displayName,
          currentVersionNumber: versions.number,
          currentVersionCreatedAt: versions.createdAt,
          memberUserId: users.id,
          memberEmail: users.email,
          memberOidcIssuer: users.oidcIssuer,
          memberOidcSub: users.oidcSub,
          memberSignedInAt: users.signedInAt,
          memberBindingTeamId: slackUserBindings.slackTeamId,
          memberRank: sql<
            number | null
          >`CASE WHEN ${users.id} IS NULL THEN NULL ELSE ${userRankSql(sql`${users.id}`, true)} END`,
        })
        .from(items)
        .leftJoin(ownerUsers, and(eq(ownerUsers.orgId, items.orgId), eq(ownerUsers.id, items.ownerUserId)))
        .leftJoin(versions, itemCurrentVersionJoin)
        .leftJoin(users, and(eq(users.orgId, items.orgId), memberJoinPred))
        .leftJoin(
          slackUserBindings,
          and(
            eq(slackUserBindings.orgId, users.orgId),
            eq(slackUserBindings.userId, users.id),
            eq(slackUserBindings.slackTeamId, slackTeamId),
          ),
        )
        .where(live);
      const firstRow = snapshotRows[0];
      if (!firstRow) return { found: false };

      const boundInfoById = new Map<
        string,
        {
          id: string;
          email: string;
          oidcIssuer: string | null;
          oidcSub: string | null;
          signedInAt: Date | null;
          bindingTeamId: string | null;
          rank: number;
        }
      >();
      const emailInfo = new Map<
        string,
        {
          email: string;
          userId: string;
          oidcIssuer: string | null;
          oidcSub: string | null;
          signedInAt: Date | null;
          bindingTeamId: string | null;
          rank: number;
        }
      >();
      for (const r of snapshotRows) {
        if (r.memberUserId === null || r.memberEmail === null) continue;
        const rank = Number(r.memberRank ?? RANK.none);
        const info = {
          id: r.memberUserId,
          email: r.memberEmail,
          oidcIssuer: r.memberOidcIssuer,
          oidcSub: r.memberOidcSub,
          signedInAt: r.memberSignedInAt,
          bindingTeamId: r.memberBindingTeamId,
          rank,
        };
        boundInfoById.set(r.memberUserId, info);
        emailInfo.set(r.memberEmail.toLowerCase(), {
          email: r.memberEmail,
          userId: r.memberUserId,
          oidcIssuer: r.memberOidcIssuer,
          oidcSub: r.memberOidcSub,
          signedInAt: r.memberSignedInAt,
          bindingTeamId: r.memberBindingTeamId,
          rank,
        });
      }

      let unverifiedMember = false;
      if (expectedSender) {
        const liveBoundOwner = liveBindings.get(expectedSender.slackUserId) ?? null;
        if (expectedSender.requireExplicitBinding) {
          if (liveBoundOwner !== expectedSender.userId) unverifiedMember = true;
        } else if (liveBoundOwner !== null) {
          // If an administrator bound the sender's Slack ID to another Hub account in flight, fail closed.
          if (liveBoundOwner !== expectedSender.userId) unverifiedMember = true;
        } else if (revokedSlackIds.has(expectedSender.slackUserId)) {
          unverifiedMember = true;
        } else {
          // Sender was matched by email fallback: verify the initiating Hub user is still eligible
          // for email fallback and its email still matches the Slack member and domain policy.
          const senderRow = boundInfoById.get(expectedSender.userId);
          const senderMember = resolvedMembers.find((m) => m.slackUserId === expectedSender.slackUserId);
          if (
            !senderRow ||
            senderRow.oidcIssuer !== null ||
            senderRow.bindingTeamId !== null ||
            (senderMember !== undefined && senderRow.email.toLowerCase() !== senderMember.email) ||
            (isEmailAllowed && !isEmailAllowed(senderRow.email))
          ) {
            unverifiedMember = true;
          }
        }
      }

      if (requireBinding && allResolved.some((m) => m.boundUserId === null)) {
        unverifiedMember = true;
      }

      let viewers = 0;
      for (const m of resolvedMembers) {
        if (m.boundUserId !== null) {
          // Explicit Slack binding: ALWAYS authorize strictly by the live bound Hub user ID and
          // verify its current Hub email still satisfies the configured domain policy.
          const info = boundInfoById.get(m.boundUserId);
          if (
            !info ||
            ((requireBinding || requiredIssuer !== null) &&
              (info.oidcIssuer === null ||
                info.oidcSub === null ||
                info.signedInAt === null ||
                (requiredIssuer !== null && info.oidcIssuer !== requiredIssuer))) ||
            (info.oidcIssuer !== null && info.signedInAt === null) ||
            (isEmailAllowed && !isEmailAllowed(info.email))
          ) {
            unverifiedMember = true;
            continue;
          }
          if (info.rank >= RANK.viewer) viewers++;
          continue;
        }
        if (requireBinding) continue;
        if (revokedSlackIds.has(m.slackUserId)) {
          // Previously bound and then unbound/replaced Slack member ID: never fall back to email!
          unverifiedMember = true;
          continue;
        }
        const matched = emailInfo.get(m.email);
        if (matched) {
          // Unbound Slack member colliding with an OIDC-bound Hub account OR ANY Hub account with
          // a Slack binding record (active or unbound/offboarded tombstone): fail closed.
          if (
            matched.oidcIssuer !== null ||
            matched.bindingTeamId !== null ||
            (isEmailAllowed && !isEmailAllowed(matched.email))
          ) {
            unverifiedMember = true;
            continue;
          }
          if (matched.rank >= RANK.viewer) viewers++;
        } else if (firstRow.everyoneRank >= RANK.viewer) {
          viewers++;
        }
      }
      // Verify identity/org eligibility for non-joined full workspace members who can read a
      // public channel without joining it.
      for (const m of resolvedWorkspaceMembers) {
        if (m.boundUserId !== null) {
          const info = boundInfoById.get(m.boundUserId);
          if (
            !info ||
            ((requireBinding || requiredIssuer !== null) &&
              (info.oidcIssuer === null ||
                info.oidcSub === null ||
                info.signedInAt === null ||
                (requiredIssuer !== null && info.oidcIssuer !== requiredIssuer))) ||
            (info.oidcIssuer !== null && info.signedInAt === null) ||
            (isEmailAllowed && !isEmailAllowed(info.email))
          ) {
            unverifiedMember = true;
          }
          continue;
        }
        if (requireBinding) {
          unverifiedMember = true;
          continue;
        }
        if (revokedSlackIds.has(m.slackUserId)) {
          unverifiedMember = true;
          continue;
        }
        const matched = emailInfo.get(m.email);
        if (
          matched &&
          (matched.oidcIssuer !== null ||
            matched.bindingTeamId !== null ||
            (isEmailAllowed && !isEmailAllowed(matched.email)))
        ) {
          unverifiedMember = true;
        }
      }

      let resolvedPosterUserId: string | null | undefined;
      if (posterSlackUserId !== undefined) {
        resolvedPosterUserId = null;
        const posterBoundId = liveBindings.get(posterSlackUserId) ?? null;
        if (posterBoundId !== null) {
          const info = boundInfoById.get(posterBoundId);
          if (info && (!isEmailAllowed || isEmailAllowed(info.email))) {
            resolvedPosterUserId = info.id;
          }
        } else if (!requireBinding && !revokedSlackIds.has(posterSlackUserId)) {
          const posterMember = resolvedMembers.find((m) => m.slackUserId === posterSlackUserId);
          if (posterMember) {
            const matched = emailInfo.get(posterMember.email);
            if (
              matched &&
              matched.oidcIssuer === null &&
              matched.bindingTeamId === null &&
              (!isEmailAllowed || isEmailAllowed(matched.email))
            ) {
              resolvedPosterUserId = matched.userId;
            }
          }
        }
      }

      return {
        found: true,
        item: {
          id: firstRow.item.id,
          title: firstRow.item.title,
          kind: firstRow.item.kind,
          dataClass: firstRow.item.dataClass,
          ownerName: firstRow.ownerName ?? "",
          versionNumber: firstRow.currentVersionNumber,
          updatedAt: firstRow.currentVersionCreatedAt,
        },
        everyoneCanView:
          !unverifiedMember && resolvedMembers.length > 0 && viewers === resolvedMembers.length,
        viewers: unverifiedMember ? 0 : viewers,
        openToOrganisation: firstRow.everyoneRank >= RANK.viewer,
        ...(unverifiedMember ? { unverifiedMember: true } : {}),
        ...(resolvedPosterUserId !== undefined ? { posterUserId: resolvedPosterUserId } : {}),
      };
    }
  }

  const [row] = await tx
    .select({
      item: items,
      everyoneRank: sql<number>`${userRankSql(null, true)}`.mapWith(Number),
      ...itemMetaColumns,
    })
    .from(items)
    .leftJoin(users, itemOwnerJoin)
    .leftJoin(versions, itemCurrentVersionJoin)
    .where(live);
  if (!row) return { found: false };

  let viewers = 0;
  if (byUserIds) {
    const ranked =
      uniqueIds.length === 0
        ? []
        : await tx
            .select({
              id: users.id,
              rank: sql<number>`${userRankSql(sql`${users.id}`, true)}`.mapWith(Number),
            })
            .from(items)
            .innerJoin(users, and(eq(users.orgId, items.orgId), inArray(users.id, uniqueIds)))
            .where(live);
    const rankById = new Map(ranked.map((r) => [r.id, r.rank]));
    for (const id of uniqueIds) {
      // Verified bound user IDs: fail closed (`RANK.none`) if the row does not exist in this org.
      const rank = rankById.get(id) ?? RANK.none;
      if (rank >= RANK.viewer) viewers++;
    }
  } else {
    const ranked =
      emails.length === 0
        ? []
        : await tx
            .select({
              email: users.email,
              rank: sql<number>`${userRankSql(sql`${users.id}`, true)}`.mapWith(Number),
            })
            .from(items)
            // Never borrow an OIDC-bound account's personal grants through an email-only lookup.
            .innerJoin(
              users,
              and(eq(users.orgId, items.orgId), inArray(users.email, emails), isNull(users.oidcIssuer)),
            )
            .where(live);
    const rankByEmail = new Map(ranked.map((r) => [r.email, r.rank]));
    for (const e of emails) {
      const rank = rankByEmail.get(e) ?? row.everyoneRank;
      if (rank >= RANK.viewer) viewers++;
    }
  }
  return {
    found: true,
    item: {
      id: row.item.id,
      title: row.item.title,
      kind: row.item.kind,
      dataClass: row.item.dataClass,
      ownerName: row.ownerName ?? "",
      versionNumber: row.currentVersionNumber,
      updatedAt: row.currentVersionCreatedAt,
    },
    // An empty audience is no audience: nobody was verified, so nothing may be shown.
    everyoneCanView: memberCount > 0 && viewers === memberCount,
    viewers,
    openToOrganisation: row.everyoneRank >= RANK.viewer,
  };
}

/** Why an unfurl showed the restricted card (`slack.unfurl` denied). */
export const SLACK_UNFURL_DENIALS = [
  "not_found",
  "audience_no_access",
  "audience_unverified",
  "audience_unknown",
  "audience_too_large",
  "channel_shared",
  "channel_public",
  "data_class",
] as const;
export type SlackUnfurlDenial = (typeof SLACK_UNFURL_DENIALS)[number];

/**
 * Records one unfurl decision. The actor is the hub person who posted the link, when the poster's
 * Slack email maps to one. The detail holds Slack ids and counts, never a title.
 */
export async function auditSlackUnfurl(
  db: Db,
  input: {
    orgId: string;
    itemId: string;
    actorUserId: string | null;
    outcome: "allowed" | "denied";
    reason?: SlackUnfurlDenial;
    detail: { slackChannel: string; slackUser: string; members: number | null; source: string | null };
  },
): Promise<void> {
  const audit: AuditInput = {
    orgId: input.orgId,
    actorUserId: input.actorUserId,
    action: "slack.unfurl",
    itemId: input.itemId,
    outcome: input.outcome,
    reason: input.reason ?? null,
    detail: {
      slack_channel: input.detail.slackChannel,
      slack_user: input.detail.slackUser,
      members: input.detail.members,
      source: input.detail.source,
    },
  };
  await writeAudit(db, audit);
}
