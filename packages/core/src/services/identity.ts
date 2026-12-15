// Verified identities to users, and principals described for display. The identity check
// itself (Cloudflare Access, agent tokens) happens in the caller; this module only maps an
// already-verified email to a user row in one organisation.

import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { type Actor, type Principal, resolveActor, type Scope } from "../access.js";
import { Denial, runAudited, writeAudit } from "../audit.js";
import type { Db, Executor } from "../db/client.js";
import {
  agents,
  agentTokens,
  auditEvents,
  cliDeviceCodes,
  comments,
  oidcSubjectWatermarks,
  oidcTransactions,
  orgFeatureFlags,
  orgs,
  slackRevokedIdentities,
  slackUserBindings,
  users,
} from "../db/schema.js";
import { ConflictError, ForbiddenError, InvalidError, NotFoundError } from "../errors.js";
import { newId } from "../ids.js";
import type { Org } from "./directory.js";
import type { FeatureFlagMap } from "./feature-flags.js";

/** A user row as the directory sees it, including whether the person has ever signed in. */
export interface DirectoryUser {
  id: string;
  orgId: string;
  email: string;
  displayName: string;
  /** Null for a row created by sharing with an email that has not signed in yet. */
  signedInAt: Date | null;
  invitedByUserId: string | null;
  oidcIssuer?: string | null;
  oidcSub?: string | null;
  sessionGeneration: number;
  createdAt: Date;
}

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** Trims and lower-cases an email; throws InvalidError unless it has exactly one `@` and no whitespace. */
export function normalizeEmail(email: unknown): string {
  const normalized = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!EMAIL.test(normalized)) throw new InvalidError("a valid email is required");
  return normalized;
}

function defaultDisplayName(email: string): string {
  return email.slice(0, email.indexOf("@")) || email;
}

const userColumns = {
  id: users.id,
  orgId: users.orgId,
  email: users.email,
  displayName: users.displayName,
  signedInAt: users.signedInAt,
  invitedByUserId: users.invitedByUserId,
  oidcIssuer: users.oidcIssuer,
  oidcSub: users.oidcSub,
  sessionGeneration: users.sessionGeneration,
  createdAt: users.createdAt,
};

export async function findUserById(
  db: Executor,
  orgId: string,
  userId: string,
): Promise<DirectoryUser | null> {
  const [row] = await db
    .select(userColumns)
    .from(users)
    .where(and(eq(users.orgId, orgId), eq(users.id, userId)));
  return row ?? null;
}

export async function findUserByEmail(
  db: Executor,
  orgId: string,
  email: string,
): Promise<DirectoryUser | null> {
  const normalized = normalizeEmail(email);
  const [row] = await db
    .select(userColumns)
    .from(users)
    .where(and(eq(users.orgId, orgId), eq(users.email, normalized)));
  return row ?? null;
}

/**
 * Returns the organisation with this name, creating it on first use. Serialised by an
 * advisory lock on the name, so concurrent first requests create exactly one.
 */
export async function ensureOrg(db: Db, input: { name: string }): Promise<Org> {
  const name = input.name?.trim();
  if (!name) throw new InvalidError("org name is required");
  const find = async (tx: Executor) => {
    const [row] = await tx
      .select({ id: orgs.id, name: orgs.name })
      .from(orgs)
      .where(eq(orgs.name, name))
      .orderBy(asc(orgs.createdAt), asc(orgs.id))
      .limit(1);
    return row ?? null;
  };
  const existing = await find(db);
  if (existing) return existing;
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ensure-org:${name}`}::text, 0))`);
    const again = await find(tx);
    if (again) return again;
    const id = newId("org");
    await tx.insert(orgs).values({ id, orgId: id, name });
    await writeAudit(tx, { orgId: id, action: "org.create", outcome: "allowed", detail: { name } });
    return { id, name };
  });
}

/**
 * Maps a VERIFIED email to a user in `orgId`: creates the user on first sign-in, or marks an
 * invited row (created by sharing) as signed in, so grants made to that email apply. The
 * email is matched trimmed and lower-cased. Audits `user.create` for a new row and
 * `user.sign_in` the first time a person signs in. The domain policy is the caller's job.
 */
export async function signInUser(
  db: Db,
  input: { orgId: string; email: string; displayName?: string | null },
): Promise<{ user: DirectoryUser; created: boolean; firstSignIn: boolean }> {
  const email = normalizeEmail(input.email);
  const existing = await findUserByEmail(db, input.orgId, email);
  if (existing?.signedInAt) return { user: existing, created: false, firstSignIn: false };

  return db.transaction(async (tx) => {
    let created = false;
    let firstSignIn = false;
    if (!existing) {
      const id = newId("user");
      const displayName = input.displayName?.trim() || defaultDisplayName(email);
      const inserted = await tx
        .insert(users)
        .values({ id, orgId: input.orgId, email, displayName, signedInAt: sql`now()` })
        .onConflictDoNothing({ target: [users.orgId, users.email] })
        .returning({ id: users.id });
      if (inserted.length > 0) {
        created = true;
        firstSignIn = true;
        await writeAudit(tx, {
          orgId: input.orgId,
          actorUserId: id,
          action: "user.create",
          outcome: "allowed",
          detail: { userId: id, via: "sign_in" },
        });
        await writeAudit(tx, {
          orgId: input.orgId,
          actorUserId: id,
          action: "user.sign_in",
          outcome: "allowed",
          detail: { userId: id, invited: false },
        });
      }
    }
    if (!created) {
      // An invited row (or one a concurrent request just created): mark the first sign-in once.
      const marked = await tx
        .update(users)
        .set({ signedInAt: sql`now()` })
        .where(and(eq(users.orgId, input.orgId), eq(users.email, email), isNull(users.signedInAt)))
        .returning({ id: users.id, invitedByUserId: users.invitedByUserId });
      const [row] = marked;
      if (row) {
        firstSignIn = true;
        await writeAudit(tx, {
          orgId: input.orgId,
          actorUserId: row.id,
          action: "user.sign_in",
          outcome: "allowed",
          detail: { userId: row.id, invited: row.invitedByUserId !== null },
        });
      }
    }
    const [user] = await tx
      .select(userColumns)
      .from(users)
      .where(and(eq(users.orgId, input.orgId), eq(users.email, email)));
    if (!user) throw new Error("signed-in user vanished");
    return { user, created, firstSignIn };
  });
}

/**
 * Maps a verified OIDC / GitHub OAuth identity `(issuer, subject)` + verified email to a user in
 * `orgId`. Binds `(orgId, issuer, subject)` verbatim so:
 *  - the same subject changing their email keeps their stable Hub user ID and grants;
 *  - a recycled email presented by a different subject is refused (`ForbiddenError`) and audited;
 *  - an unsigned invitation row created by sharing (`invitedByUserId IS NOT NULL`, `signedInAt IS NULL`,
 *    `oidcIssuer IS NULL`, `oidcSub IS NULL`) is linked once on first OIDC sign-in;
 *  - any other unbound account (`signedInAt IS NOT NULL` or `invitedByUserId IS NULL`) is NOT
 *    auto-claimed by email (prevents post-migration or directory-provisioned takeover via a recycled address).
 */
const UNICODE_CONTROL_RE = /\p{Cc}/u;
const PRINTABLE_ASCII_RE = /^[ -~]+$/;

/** Shared OIDC subject validator (OIDC Core §2: non-empty <= 255 printable ASCII characters, preserving valid spaces and case). */
export function isValidOidcSubject(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= 255 && PRINTABLE_ASCII_RE.test(value)
  );
}

function isPgUniqueViolation(err: unknown, constraint?: string): boolean {
  const e = err as { code?: string; constraint_name?: string; constraint?: string; cause?: unknown } | null;
  if (!e || typeof e !== "object") return false;
  if (e.code === "23505") {
    if (!constraint) return true;
    const name = e.constraint_name ?? e.constraint;
    return !name || name === constraint;
  }
  return e.cause ? isPgUniqueViolation(e.cause, constraint) : false;
}

/**
 * Thrown when an older overlapping OIDC callback arrives after a newer successful sign-in
 * already updated the account (e.g., an email rename). Callers must clear only the stale
 * transaction cookie and preserve the newer tab's valid session cookie.
 */
export class StaleOidcCallbackError extends ForbiddenError {
  constructor(message = "a newer sign-in already updated your account; please sign in again") {
    super(message);
    this.name = "StaleOidcCallbackError";
  }
}

/** Samples PostgreSQL's monotonic `clock_timestamp()::text` to order verified IdP evidence. */
export async function sampleDbClockTimestamp(db: Db): Promise<string> {
  const [row] = (await db.execute(sql`SELECT clock_timestamp()::text AS now`)) as unknown as {
    now: string;
  }[];
  if (!row?.now) throw new Error("failed to sample database clock_timestamp()");
  return row.now;
}

export async function signInOidcUser(
  db: Db,
  input: {
    orgId: string;
    issuer: string;
    subject: string;
    email: string;
    displayName?: string | null;
    /** PostgreSQL `timestamptz::text` from the consumed OIDC transaction; rejects callbacks started at/before a newer denial. */
    authInitiatedAtPg?: string | null;
    /** PostgreSQL `timestamptz::text` captured right after verified IdP evidence was received. */
    evidenceObservedAtPg?: string | null;
  },
): Promise<{ user: DirectoryUser; created: boolean; firstSignIn: boolean }> {
  const { issuer, subject } = input;
  if (
    typeof issuer !== "string" ||
    issuer.length === 0 ||
    issuer.length > 512 ||
    UNICODE_CONTROL_RE.test(issuer)
  ) {
    throw new InvalidError("a valid OIDC issuer is required");
  }
  if (!isValidOidcSubject(subject)) {
    throw new InvalidError("a valid OIDC subject is required");
  }
  const email = normalizeEmail(input.email);
  const displayNameInput = input.displayName?.trim() || null;

  const linkOrRefuseByEmail = async (
    tx: Executor,
    byEmail: DirectoryUser & { oidcIssuer: string | null; oidcSub: string | null },
  ): Promise<{ user: DirectoryUser; created: boolean; firstSignIn: boolean }> => {
    if (byEmail.oidcIssuer !== null || byEmail.oidcSub !== null) {
      throw new Denial(
        {
          orgId: input.orgId,
          action: "user.sign_in",
          outcome: "denied",
          reason: "oidc_subject_mismatch",
        },
        new ForbiddenError("this email address is already bound to a different identity"),
      );
    }
    if (byEmail.signedInAt !== null || byEmail.invitedByUserId === null) {
      throw new Denial(
        {
          orgId: input.orgId,
          action: "user.sign_in",
          outcome: "denied",
          reason: "oidc_unbound_existing_account",
        },
        new ForbiddenError(
          "this email address belongs to an existing account without an OIDC binding; contact an administrator to link it",
        ),
      );
    }
    const [slackBound] = await tx
      .select({ slackTeamId: slackUserBindings.slackTeamId })
      .from(slackUserBindings)
      .where(and(eq(slackUserBindings.orgId, input.orgId), eq(slackUserBindings.userId, byEmail.id)))
      .limit(1);
    const [priorComment] = slackBound
      ? [undefined]
      : await tx
          .select({ id: comments.id })
          .from(comments)
          .where(and(eq(comments.orgId, input.orgId), eq(comments.authorUserId, byEmail.id)))
          .limit(1);
    const [priorAudit] =
      slackBound || priorComment
        ? [undefined]
        : await tx
            .select({ id: auditEvents.id })
            .from(auditEvents)
            .where(and(eq(auditEvents.orgId, input.orgId), eq(auditEvents.actorUserId, byEmail.id)))
            .limit(1);
    if (slackBound || priorComment || priorAudit) {
      throw new Denial(
        {
          orgId: input.orgId,
          action: "user.sign_in",
          outcome: "denied",
          reason: "oidc_unbound_existing_account",
        },
        new ForbiddenError(
          "this email address belongs to an existing Slack-bound or previously active account without an OIDC binding; contact an administrator to link it",
        ),
      );
    }
    const [linked] = await tx
      .update(users)
      .set({
        oidcIssuer: issuer,
        oidcSub: subject,
        signedInAt: sql`now()`,
        ...(displayNameInput ? { displayName: displayNameInput } : {}),
      })
      .where(
        and(
          eq(users.orgId, input.orgId),
          eq(users.id, byEmail.id),
          isNull(users.oidcIssuer),
          isNull(users.oidcSub),
          isNull(users.signedInAt),
          isNotNull(users.invitedByUserId),
        ),
      )
      .returning(userColumns);
    if (!linked) {
      throw new Denial(
        {
          orgId: input.orgId,
          action: "user.sign_in",
          outcome: "denied",
          reason: "oidc_subject_mismatch",
        },
        new ForbiddenError("this email address is already bound to a different identity"),
      );
    }
    await writeAudit(tx, {
      orgId: input.orgId,
      actorUserId: linked.id,
      action: "user.sign_in",
      outcome: "allowed",
      detail: { userId: linked.id, invited: linked.invitedByUserId !== null },
    });
    await recordOidcSubjectSuccessWatermarkTx(
      tx,
      input.orgId,
      issuer,
      subject,
      input.evidenceObservedAtPg ?? input.authInitiatedAtPg,
    );
    return { user: linked, created: false, firstSignIn: true };
  };

  let deniedCollision = false;
  const result = await runAudited(db, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`oidc-signin:${input.orgId}`}::text, 0))`,
    );

    // Check per-(org, issuer, sub) high-water marks BEFORE both existing-subject updates and
    // first binding (account creation or invitation claim) so an older overlapping callback can
    // never undo a newer denial (even for an unbound subject) or revert a newer email rename.
    const [watermark] =
      input.authInitiatedAtPg || input.evidenceObservedAtPg
        ? await tx
            .select({
              deniedAfterInitiation: input.authInitiatedAtPg
                ? sql<boolean>`(${oidcSubjectWatermarks.lastDeniedAt} IS NOT NULL AND ${oidcSubjectWatermarks.lastDeniedAt} >= ${input.authInitiatedAtPg}::timestamptz)`
                : sql<boolean>`false`,
              deniedAfterEvidence: input.evidenceObservedAtPg
                ? sql<boolean>`(${oidcSubjectWatermarks.lastDeniedAt} IS NOT NULL AND ${oidcSubjectWatermarks.lastDeniedAt} >= ${input.evidenceObservedAtPg}::timestamptz)`
                : sql<boolean>`false`,
              succeededAfterInitiation: input.authInitiatedAtPg
                ? sql<boolean>`(${oidcSubjectWatermarks.lastSucceededAt} IS NOT NULL AND ${oidcSubjectWatermarks.lastSucceededAt} >= ${input.authInitiatedAtPg}::timestamptz)`
                : sql<boolean>`false`,
              succeededAfterEvidence: input.evidenceObservedAtPg
                ? sql<boolean>`(${oidcSubjectWatermarks.lastSucceededAt} IS NOT NULL AND ${oidcSubjectWatermarks.lastSucceededAt} >= ${input.evidenceObservedAtPg}::timestamptz)`
                : sql<boolean>`false`,
            })
            .from(oidcSubjectWatermarks)
            .where(
              and(
                eq(oidcSubjectWatermarks.orgId, input.orgId),
                eq(oidcSubjectWatermarks.oidcIssuer, issuer),
                eq(oidcSubjectWatermarks.oidcSub, subject),
              ),
            )
        : [undefined];

    if (watermark?.deniedAfterInitiation || watermark?.deniedAfterEvidence) {
      throw new Denial(
        {
          orgId: input.orgId,
          action: "user.sign_in",
          outcome: "denied",
          reason: "oidc_stale_callback_after_denial",
        },
        new StaleOidcCallbackError(
          "your sign-in session was invalidated while signing in; please sign in again",
        ),
      );
    }

    const [bySubject] = await tx
      .select({
        ...userColumns,
        deniedAfterInitiation: input.authInitiatedAtPg
          ? sql<boolean>`(${users.oidcDeniedAt} IS NOT NULL AND ${users.oidcDeniedAt} >= ${input.authInitiatedAtPg}::timestamptz)`
          : sql<boolean>`false`,
      })
      .from(users)
      .where(and(eq(users.orgId, input.orgId), eq(users.oidcIssuer, issuer), eq(users.oidcSub, subject)));

    if (bySubject) {
      if (bySubject.deniedAfterInitiation) {
        throw new Denial(
          {
            orgId: input.orgId,
            actorUserId: bySubject.id,
            action: "user.sign_in",
            outcome: "denied",
            reason: "oidc_stale_callback_after_denial",
          },
          new StaleOidcCallbackError(
            "your sign-in session was invalidated while signing in; please sign in again",
          ),
        );
      }
      if (
        bySubject.email !== email &&
        (watermark?.succeededAfterInitiation || watermark?.succeededAfterEvidence)
      ) {
        throw new Denial(
          {
            orgId: input.orgId,
            actorUserId: bySubject.id,
            action: "user.sign_in",
            outcome: "denied",
            reason: "oidc_stale_callback_after_success",
          },
          new StaleOidcCallbackError("a newer sign-in already updated your account; please sign in again"),
        );
      }
      let firstSignIn = false;
      if (bySubject.email !== email) {
        const [emailOwner] = await tx
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.orgId, input.orgId), eq(users.email, email)));
        if (emailOwner && emailOwner.id !== bySubject.id) {
          // Revoke existing sessions, delegated tokens, and approved device codes AND record the
          // denial audit on this SAME connection/transaction (no nested db.transaction pool stall).
          await recordOidcSubjectDenialWatermarkTx(tx, input.orgId, issuer, subject);
          await revokeUserCredentialsTx(tx, input.orgId, bySubject.id);
          await writeAudit(tx, {
            orgId: input.orgId,
            actorUserId: bySubject.id,
            action: "user.sign_in",
            outcome: "denied",
            reason: "oidc_email_collision",
          });
          deniedCollision = true;
          return { user: bySubject, created: false, firstSignIn: false };
        }
        let updated: DirectoryUser | undefined;
        try {
          // Run the UPDATE inside a savepoint on this SAME connection so a concurrent invitation
          // causing `users_org_email_unique` rolls back only the savepoint and lets us commit the
          // exact same credential revocation and denial audit on `tx`.
          updated = await tx.transaction(async (sp) => {
            const [row] = await sp
              .update(users)
              .set({
                email,
                ...(bySubject.signedInAt === null ? { signedInAt: sql`now()` } : {}),
              })
              .where(and(eq(users.orgId, input.orgId), eq(users.id, bySubject.id)))
              .returning(userColumns);
            return row;
          });
        } catch (err) {
          if (isPgUniqueViolation(err, "users_org_email_unique")) {
            await recordOidcSubjectDenialWatermarkTx(tx, input.orgId, issuer, subject);
            await revokeUserCredentialsTx(tx, input.orgId, bySubject.id);
            await writeAudit(tx, {
              orgId: input.orgId,
              actorUserId: bySubject.id,
              action: "user.sign_in",
              outcome: "denied",
              reason: "oidc_email_collision",
            });
            deniedCollision = true;
            return { user: bySubject, created: false, firstSignIn: false };
          }
          throw err;
        }
        if (!updated) throw new Error("signed-in user vanished");
        if (bySubject.signedInAt === null) {
          firstSignIn = true;
          await writeAudit(tx, {
            orgId: input.orgId,
            actorUserId: updated.id,
            action: "user.sign_in",
            outcome: "allowed",
            detail: { userId: updated.id, invited: updated.invitedByUserId !== null },
          });
        }
        await recordOidcSubjectSuccessWatermarkTx(
          tx,
          input.orgId,
          issuer,
          subject,
          input.evidenceObservedAtPg ?? input.authInitiatedAtPg,
        );
        return { user: updated, created: false, firstSignIn };
      }
      if (bySubject.signedInAt === null) {
        const [updated] = await tx
          .update(users)
          .set({ signedInAt: sql`now()` })
          .where(and(eq(users.orgId, input.orgId), eq(users.id, bySubject.id)))
          .returning(userColumns);
        if (!updated) throw new Error("signed-in user vanished");
        await writeAudit(tx, {
          orgId: input.orgId,
          actorUserId: updated.id,
          action: "user.sign_in",
          outcome: "allowed",
          detail: { userId: updated.id, invited: updated.invitedByUserId !== null },
        });
        await recordOidcSubjectSuccessWatermarkTx(
          tx,
          input.orgId,
          issuer,
          subject,
          input.evidenceObservedAtPg ?? input.authInitiatedAtPg,
        );
        return { user: updated, created: false, firstSignIn: true };
      }
      await recordOidcSubjectSuccessWatermarkTx(
        tx,
        input.orgId,
        issuer,
        subject,
        input.evidenceObservedAtPg ?? input.authInitiatedAtPg,
      );
      return { user: bySubject, created: false, firstSignIn: false };
    }

    const selectByEmail = async () => {
      const [row] = await tx
        .select({
          ...userColumns,
          oidcIssuer: users.oidcIssuer,
          oidcSub: users.oidcSub,
        })
        .from(users)
        .where(and(eq(users.orgId, input.orgId), eq(users.email, email)));
      return row ?? null;
    };

    const byEmail = await selectByEmail();
    if (byEmail) return linkOrRefuseByEmail(tx, byEmail);

    const id = newId("user");
    const displayName = displayNameInput || defaultDisplayName(email);
    const [inserted] = await tx
      .insert(users)
      .values({
        id,
        orgId: input.orgId,
        email,
        displayName,
        signedInAt: sql`now()`,
        oidcIssuer: issuer,
        oidcSub: subject,
      })
      .onConflictDoNothing({ target: [users.orgId, users.email] })
      .returning(userColumns);
    if (!inserted) {
      // Concurrent invitation insert won the (org_id, email) slot; re-read and apply linking policy.
      const raced = await selectByEmail();
      if (!raced) throw new Error("signed-in user vanished");
      return linkOrRefuseByEmail(tx, raced);
    }
    await writeAudit(tx, {
      orgId: input.orgId,
      actorUserId: id,
      action: "user.create",
      outcome: "allowed",
      detail: { userId: id, via: "oidc_sign_in" },
    });
    await writeAudit(tx, {
      orgId: input.orgId,
      actorUserId: id,
      action: "user.sign_in",
      outcome: "allowed",
      detail: { userId: id, invited: false },
    });
    await recordOidcSubjectSuccessWatermarkTx(
      tx,
      input.orgId,
      issuer,
      subject,
      input.evidenceObservedAtPg ?? input.authInitiatedAtPg,
    );
    return { user: inserted, created: true, firstSignIn: true };
  });
  if (deniedCollision) {
    throw new ForbiddenError("this email address is already associated with another account");
  }
  return result;
}

export type PrincipalDescription =
  | { type: "user"; orgId: string; user: DirectoryUser }
  | {
      type: "agent";
      orgId: string;
      agent: { id: string; kind: "delegated" | "service"; name: string };
      scopes: Scope[];
      tokenId: string | null;
      /** The person a delegated agent acts for; null for a service agent. */
      actsFor: DirectoryUser | null;
    };

/** Who a principal is, for display (`GET /api/me`). */
export async function describePrincipal(db: Db, principal: Principal): Promise<PrincipalDescription> {
  const actor = await resolveActor(db, principal);
  const userRow = async (id: string | null) => {
    if (!id) return null;
    const [row] = await db
      .select(userColumns)
      .from(users)
      .where(and(eq(users.orgId, actor.orgId), eq(users.id, id)));
    return row ?? null;
  };
  if (actor.agentKind === null) {
    const user = await userRow(actor.userId);
    if (!user) throw new InvalidError("unknown user principal");
    return { type: "user", orgId: actor.orgId, user };
  }
  const [agent] = await db
    .select({ id: agents.id, kind: agents.kind, name: agents.name })
    .from(agents)
    .where(eq(agents.id, actor.agentId as string));
  if (!agent) throw new InvalidError("unknown agent principal");
  return {
    type: "agent",
    orgId: actor.orgId,
    agent,
    scopes: [...(actor.scopes ?? [])],
    tokenId: actor.tokenId,
    actsFor: await userRow(actor.userId),
  };
}

const SLACK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface SlackUserBinding {
  orgId: string;
  userId: string;
  slackTeamId: string;
  slackUserId: string;
  createdAt: Date;
}

/**
 * Binds a verified Slack identity `(slackTeamId, slackUserId)` to an existing Hub user in `orgId`.
 * Rejects attempts to hijack a Slack identity already bound to a different Hub user.
 * When `requireOidcVerified` is true (OIDC deployments), refuses un-enrolled invitations that have
 * not yet completed OIDC subject binding so an invited account cannot be used via Slack and later
 * auto-claimed by a different OIDC subject.
 */
export interface AdminActorVerification {
  /** Expected browser session generation (for `AUTH_MODE=oidc` human sessions). */
  expectedSessionGen?: number;
  /** Active canonical OIDC issuer in `AUTH_MODE=oidc`, or `null`/undefined outside OIDC mode. */
  expectedOidcIssuer?: string | null;
  /** Re-verifies the acting user's live email against allowed domains AND org-admin status. */
  isActorAllowed: (email: string) => boolean;
  /** Required scope when authenticating via a delegated agent bearer token. */
  requiredAgentScope?: Scope;
  /** When set for a bearer-backed agent actor, rechecks live `agent_tokens` flag under the org lock. */
  requireAgentTokensEnabled?: { defaults: FeatureFlagMap };
}

/** Acquires the canonical per-organization identity lock (`oidc-signin:<org>`). */
export async function lockOidcOrgTx(tx: Executor, orgId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`oidc-signin:${orgId}`}::text, 0))`);
}

/**
 * Re-verifies an organization administrator's live session/token eligibility inside the
 * committing transaction under the canonical lock order:
 * `oidc-signin:<org>` -> `org-feature-flag:<org>:agent_tokens` (if applicable) -> `users FOR SHARE`
 * -> `agent_tokens FOR SHARE`.
 */
export async function verifyAdminActorTx(
  tx: Executor,
  actor: Actor,
  verification: AdminActorVerification,
  opts?: { alreadyLockedOidcOrg?: boolean },
): Promise<{ ok: true } | { ok: false; reason: string; message: string }> {
  if (!opts?.alreadyLockedOidcOrg) {
    await lockOidcOrgTx(tx, actor.orgId);
  }
  if (!actor.userId) {
    return {
      ok: false,
      reason: "admin_required",
      message: "only an organisation administrator can perform this action",
    };
  }
  if (actor.agentId !== null && actor.tokenId && verification.requireAgentTokensEnabled) {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`org-feature-flag:${actor.orgId}:agent_tokens`}::text, 0))`,
    );
    const [flagRow] = await tx
      .select({ enabled: orgFeatureFlags.enabled })
      .from(orgFeatureFlags)
      .where(and(eq(orgFeatureFlags.orgId, actor.orgId), eq(orgFeatureFlags.flagKey, "agent_tokens")));
    const enabled = flagRow ? flagRow.enabled : verification.requireAgentTokensEnabled.defaults.agent_tokens;
    if (!enabled) {
      return {
        ok: false,
        reason: "feature_disabled",
        message: "agent tokens are disabled for this organization",
      };
    }
  }
  const [user] = await tx
    .select({
      email: users.email,
      oidcIssuer: users.oidcIssuer,
      oidcSub: users.oidcSub,
      signedInAt: users.signedInAt,
      sessionGeneration: users.sessionGeneration,
    })
    .from(users)
    .where(and(eq(users.orgId, actor.orgId), eq(users.id, actor.userId)))
    .for("share");

  const requiredIssuer =
    typeof verification.expectedOidcIssuer === "string" && verification.expectedOidcIssuer.length > 0
      ? verification.expectedOidcIssuer
      : null;

  if (
    !user ||
    (user.oidcIssuer !== null && user.signedInAt === null) ||
    (requiredIssuer !== null &&
      (user.oidcIssuer !== requiredIssuer || user.oidcSub === null || user.signedInAt === null)) ||
    (verification.expectedSessionGen !== undefined &&
      user.sessionGeneration !== verification.expectedSessionGen)
  ) {
    return {
      ok: false,
      reason: "session_revoked",
      message: "your sign-in session is no longer valid; sign in again",
    };
  }

  if (!verification.isActorAllowed(user.email)) {
    return {
      ok: false,
      reason: "admin_required",
      message: "only an organisation administrator can perform this action",
    };
  }

  if (actor.agentId !== null) {
    if (actor.agentKind !== "delegated") {
      return {
        ok: false,
        reason: "agent_forbidden",
        message: "service tokens cannot perform organisation administrator actions",
      };
    }
    if (verification.requiredAgentScope && !actor.scopes?.includes(verification.requiredAgentScope)) {
      return {
        ok: false,
        reason: `missing_scope:${verification.requiredAgentScope}`,
        message: `this action requires the explicit ${verification.requiredAgentScope} scope`,
      };
    }
    if (requiredIssuer !== null && !actor.tokenId) {
      return {
        ok: false,
        reason: "token_revoked",
        message: "your agent token is no longer valid; sign in again",
      };
    }
    if (actor.tokenId) {
      const [tokenRow] = await tx
        .select({
          id: agentTokens.id,
          issuedOidcIssuer: agentTokens.issuedOidcIssuer,
        })
        .from(agentTokens)
        .where(
          and(
            eq(agentTokens.orgId, actor.orgId),
            eq(agentTokens.id, actor.tokenId),
            eq(agentTokens.agentId, actor.agentId),
            isNull(agentTokens.revokedAt),
            or(isNull(agentTokens.expiresAt), gt(agentTokens.expiresAt, sql`clock_timestamp()`)),
            verification.requiredAgentScope
              ? sql`${verification.requiredAgentScope} = ANY(${agentTokens.scopes})`
              : undefined,
          ),
        )
        .for("share");
      if (!tokenRow || (requiredIssuer !== null && tokenRow.issuedOidcIssuer !== requiredIssuer)) {
        return {
          ok: false,
          reason: "token_revoked",
          message: "your agent token is no longer valid; sign in again",
        };
      }
    }
  }

  return { ok: true };
}

async function verifySlackBindingActorTx(
  tx: Executor,
  input: {
    orgId: string;
    actorUserId?: string | null;
    actorExpectedSessionGen?: number;
    actorExpectedOidcIssuer?: string | null;
    isActorAllowed?: (email: string) => boolean;
  },
): Promise<void> {
  if (
    !input.actorUserId ||
    (input.actorExpectedSessionGen === undefined &&
      input.actorExpectedOidcIssuer === undefined &&
      input.isActorAllowed === undefined)
  ) {
    return;
  }
  const [actor] = await tx
    .select({
      email: users.email,
      oidcIssuer: users.oidcIssuer,
      oidcSub: users.oidcSub,
      signedInAt: users.signedInAt,
      sessionGeneration: users.sessionGeneration,
    })
    .from(users)
    .where(and(eq(users.orgId, input.orgId), eq(users.id, input.actorUserId)))
    .for("share");
  const requiredIssuer =
    typeof input.actorExpectedOidcIssuer === "string" && input.actorExpectedOidcIssuer.length > 0
      ? input.actorExpectedOidcIssuer
      : null;
  if (
    !actor ||
    (actor.oidcIssuer !== null && actor.signedInAt === null) ||
    (requiredIssuer !== null &&
      (actor.oidcIssuer !== requiredIssuer || actor.oidcSub === null || actor.signedInAt === null)) ||
    (input.actorExpectedSessionGen !== undefined &&
      actor.sessionGeneration !== input.actorExpectedSessionGen) ||
    (input.isActorAllowed !== undefined && !input.isActorAllowed(actor.email))
  ) {
    throw new ForbiddenError("your sign-in session is no longer valid; sign in again");
  }
}

export async function bindSlackUser(
  db: Db,
  input: {
    orgId: string;
    userId: string;
    slackTeamId: string;
    slackUserId: string;
    actorUserId?: string | null;
    requireOidcVerified?: boolean;
    /** When set, requires the target user's bound OIDC identity to match this exact active issuer. */
    expectedOidcIssuer?: string | null;
    /** When set, re-verifies the acting admin's session generation under the identity lock. */
    actorExpectedSessionGen?: number;
    /** When set, re-verifies the acting admin's active OIDC issuer under the identity lock. */
    actorExpectedOidcIssuer?: string | null;
    /** When set, re-verifies the acting admin's live email & admin status under the identity lock. */
    isActorAllowed?: (email: string) => boolean;
  },
): Promise<SlackUserBinding> {
  const slackTeamId = input.slackTeamId.trim();
  const slackUserId = input.slackUserId.trim();
  if (!SLACK_ID_RE.test(slackTeamId)) throw new InvalidError("a valid Slack team id is required");
  if (!SLACK_ID_RE.test(slackUserId)) throw new InvalidError("a valid Slack user id is required");

  return runAudited(db, async (tx) => {
    // Lock order: oidc-signin:<org> then slack-bind:<org>:<team>. Serializes against both OIDC
    // first-sign-in linking and concurrent Slack reads/writes.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`oidc-signin:${input.orgId}`}::text, 0))`,
    );
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`slack-bind:${input.orgId}:${slackTeamId}`}::text, 0))`,
    );
    await verifySlackBindingActorTx(tx, input);

    const [target] = await tx
      .select({
        id: users.id,
        oidcIssuer: users.oidcIssuer,
        oidcSub: users.oidcSub,
        signedInAt: users.signedInAt,
      })
      .from(users)
      .where(and(eq(users.orgId, input.orgId), eq(users.id, input.userId)));
    if (!target) throw new NotFoundError("user not found");
    const requiredIssuer =
      typeof input.expectedOidcIssuer === "string" && input.expectedOidcIssuer.length > 0
        ? input.expectedOidcIssuer
        : null;
    if (
      (input.requireOidcVerified || requiredIssuer !== null) &&
      (target.oidcIssuer === null ||
        target.oidcSub === null ||
        target.signedInAt === null ||
        (requiredIssuer !== null && target.oidcIssuer !== requiredIssuer))
    ) {
      throw new ConflictError("user must complete OIDC sign-in before binding a Slack identity");
    }

    const [existingSlack] = await tx
      .select({ userId: slackUserBindings.userId })
      .from(slackUserBindings)
      .where(
        and(
          eq(slackUserBindings.orgId, input.orgId),
          eq(slackUserBindings.slackTeamId, slackTeamId),
          eq(slackUserBindings.slackUserId, slackUserId),
        ),
      );
    if (existingSlack && existingSlack.userId !== input.userId) {
      throw new ConflictError("this Slack user is already bound to a different Hub account");
    }

    // If this Hub user previously held a different Slack member ID, record that old Slack ID as
    // revoked so it cannot fall back to email matching for another Hub account.
    const [prevForUser] = await tx
      .select({ slackUserId: slackUserBindings.slackUserId })
      .from(slackUserBindings)
      .where(
        and(
          eq(slackUserBindings.orgId, input.orgId),
          eq(slackUserBindings.userId, input.userId),
          eq(slackUserBindings.slackTeamId, slackTeamId),
        ),
      );
    if (prevForUser?.slackUserId && prevForUser.slackUserId !== slackUserId) {
      await tx
        .insert(slackRevokedIdentities)
        .values({
          orgId: input.orgId,
          slackTeamId,
          slackUserId: prevForUser.slackUserId,
        })
        .onConflictDoUpdate({
          target: [
            slackRevokedIdentities.orgId,
            slackRevokedIdentities.slackTeamId,
            slackRevokedIdentities.slackUserId,
          ],
          set: { revokedAt: sql`now()` },
        });
    }

    // Explicit enrollment clears any prior revocation on the newly bound Slack member ID.
    await tx
      .delete(slackRevokedIdentities)
      .where(
        and(
          eq(slackRevokedIdentities.orgId, input.orgId),
          eq(slackRevokedIdentities.slackTeamId, slackTeamId),
          eq(slackRevokedIdentities.slackUserId, slackUserId),
        ),
      );

    let bound:
      | {
          orgId: string;
          userId: string;
          slackTeamId: string;
          slackUserId: string | null;
          createdAt: Date;
        }
      | undefined;
    try {
      [bound] = await tx
        .insert(slackUserBindings)
        .values({
          orgId: input.orgId,
          userId: input.userId,
          slackTeamId,
          slackUserId,
        })
        .onConflictDoUpdate({
          target: [slackUserBindings.orgId, slackUserBindings.userId, slackUserBindings.slackTeamId],
          set: {
            slackUserId,
            updatedAt: sql`now()`,
          },
        })
        .returning({
          orgId: slackUserBindings.orgId,
          userId: slackUserBindings.userId,
          slackTeamId: slackUserBindings.slackTeamId,
          slackUserId: slackUserBindings.slackUserId,
          createdAt: slackUserBindings.createdAt,
        });
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new ConflictError("this Slack user is already bound to a different Hub account");
      }
      throw err;
    }

    await writeAudit(tx, {
      orgId: input.orgId,
      actorUserId: input.actorUserId ?? null,
      action: "slack.user_bind",
      outcome: "allowed",
      detail: { userId: input.userId, slack_team: slackTeamId, slack_user: slackUserId },
    });
    if (!bound || bound.slackUserId === null) throw new Error("inserted Slack binding vanished");
    return {
      orgId: bound.orgId,
      userId: bound.userId,
      slackTeamId: bound.slackTeamId,
      slackUserId: bound.slackUserId,
      createdAt: bound.createdAt,
    };
  });
}

/**
 * Revokes a Hub user's active Slack binding for `slackTeamId`, if present.
 * Preserves a tombstoned row (`slack_user_id = NULL`) so offboarding a previously bound account
 * never re-enables email-based Slack fallback for that user in this workspace.
 */
export async function unbindSlackUser(
  db: Db,
  input: {
    orgId: string;
    userId: string;
    slackTeamId: string;
    actorUserId?: string | null;
    /** When set, re-verifies the acting admin's session generation under the identity lock. */
    actorExpectedSessionGen?: number;
    /** When set, re-verifies the acting admin's active OIDC issuer under the identity lock. */
    actorExpectedOidcIssuer?: string | null;
    /** When set, re-verifies the acting admin's live email & admin status under the identity lock. */
    isActorAllowed?: (email: string) => boolean;
  },
): Promise<boolean> {
  const slackTeamId = input.slackTeamId.trim();
  if (!SLACK_ID_RE.test(slackTeamId)) throw new InvalidError("a valid Slack team id is required");
  return runAudited(db, async (tx) => {
    // Canonical lock order: oidc-signin:<org> then slack-bind:<org>:<team>.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`oidc-signin:${input.orgId}`}::text, 0))`,
    );
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`slack-bind:${input.orgId}:${slackTeamId}`}::text, 0))`,
    );
    await verifySlackBindingActorTx(tx, input);
    const [existing] = await tx
      .select({ slackUserId: slackUserBindings.slackUserId })
      .from(slackUserBindings)
      .where(
        and(
          eq(slackUserBindings.orgId, input.orgId),
          eq(slackUserBindings.userId, input.userId),
          eq(slackUserBindings.slackTeamId, slackTeamId),
          isNotNull(slackUserBindings.slackUserId),
        ),
      );
    if (!existing) return false;
    await tx
      .update(slackUserBindings)
      .set({ slackUserId: null, updatedAt: sql`now()` })
      .where(
        and(
          eq(slackUserBindings.orgId, input.orgId),
          eq(slackUserBindings.userId, input.userId),
          eq(slackUserBindings.slackTeamId, slackTeamId),
        ),
      );
    // Preserve the revoked Slack member ID per org/workspace so it can NEVER fall back to email
    // matching for ANY other Hub account until explicitly re-enrolled via `bindSlackUser`.
    if (existing.slackUserId) {
      await tx
        .insert(slackRevokedIdentities)
        .values({
          orgId: input.orgId,
          slackTeamId,
          slackUserId: existing.slackUserId,
        })
        .onConflictDoUpdate({
          target: [
            slackRevokedIdentities.orgId,
            slackRevokedIdentities.slackTeamId,
            slackRevokedIdentities.slackUserId,
          ],
          set: { revokedAt: sql`now()` },
        });
    }
    await writeAudit(tx, {
      orgId: input.orgId,
      actorUserId: input.actorUserId ?? null,
      action: "slack.user_unbind",
      outcome: "allowed",
      detail: {
        userId: input.userId,
        slack_team: slackTeamId,
        slack_user: existing.slackUserId,
      },
    });
    return true;
  });
}

/**
 * Returns true if `userId` has ANY Slack binding record in `slackTeamId` — either an active
 * binding or a tombstoned (unbound) record requiring explicit re-enrollment instead of email fallback.
 */
export async function hasSlackBindingRecord(
  db: Db,
  orgId: string,
  slackTeamId: string,
  userId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ slackTeamId: slackUserBindings.slackTeamId })
    .from(slackUserBindings)
    .where(
      and(
        eq(slackUserBindings.orgId, orgId),
        eq(slackUserBindings.slackTeamId, slackTeamId),
        eq(slackUserBindings.userId, userId),
      ),
    );
  return row !== undefined;
}

/**
 * Returns true if `slackUserId` was previously bound and then unbound/replaced in `slackTeamId`
 * and has not been explicitly re-enrolled.
 */
export async function isSlackIdentityRevoked(
  db: Db,
  orgId: string,
  slackTeamId: string,
  slackUserId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ slackUserId: slackRevokedIdentities.slackUserId })
    .from(slackRevokedIdentities)
    .where(
      and(
        eq(slackRevokedIdentities.orgId, orgId),
        eq(slackRevokedIdentities.slackTeamId, slackTeamId),
        eq(slackRevokedIdentities.slackUserId, slackUserId),
      ),
    );
  return row !== undefined;
}

/**
 * Email-fallback lookup for Slack in non-OIDC deployments: returns the Hub user ONLY when they
 * have neither an OIDC subject binding nor any Slack binding record (active or unbound tombstone)
 * in `slackTeamId`, and (when `slackUserId` is given) the Slack member ID itself is not revoked.
 */
export async function findUnboundUserByEmailForSlack(
  db: Db,
  orgId: string,
  slackTeamId: string,
  email: string,
  slackUserId?: string,
): Promise<DirectoryUser | null> {
  if (slackUserId && (await isSlackIdentityRevoked(db, orgId, slackTeamId, slackUserId))) {
    return null;
  }
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  const [row] = await db
    .select({
      ...userColumns,
      oidcIssuer: users.oidcIssuer,
      bindingTeamId: slackUserBindings.slackTeamId,
    })
    .from(users)
    .leftJoin(
      slackUserBindings,
      and(
        eq(slackUserBindings.orgId, users.orgId),
        eq(slackUserBindings.userId, users.id),
        eq(slackUserBindings.slackTeamId, slackTeamId),
      ),
    )
    .where(and(eq(users.orgId, orgId), eq(users.email, normalized)));
  if (!row || row.oidcIssuer !== null || row.bindingTeamId !== null) return null;
  return {
    id: row.id,
    orgId: row.orgId,
    email: row.email,
    displayName: row.displayName,
    createdAt: row.createdAt,
    signedInAt: row.signedInAt,
    invitedByUserId: row.invitedByUserId,
    sessionGeneration: row.sessionGeneration,
  };
}

/** Resolves a verified Slack `(teamId, userId)` binding to its Hub user, or null if unbound. */
export async function findUserBySlackId(
  db: Db,
  orgId: string,
  slackTeamId: string,
  slackUserId: string,
): Promise<DirectoryUser | null> {
  const [row] = await db
    .select(userColumns)
    .from(slackUserBindings)
    .innerJoin(users, and(eq(users.orgId, slackUserBindings.orgId), eq(users.id, slackUserBindings.userId)))
    .where(
      and(
        eq(slackUserBindings.orgId, orgId),
        eq(slackUserBindings.slackTeamId, slackTeamId),
        eq(slackUserBindings.slackUserId, slackUserId),
      ),
    );
  return row ?? null;
}

/** Looks up the Slack user ID bound to a Hub user in `slackTeamId`, or null if unbound. */
export async function findSlackUserIdForUser(
  db: Db,
  orgId: string,
  slackTeamId: string,
  userId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ slackUserId: slackUserBindings.slackUserId })
    .from(slackUserBindings)
    .where(
      and(
        eq(slackUserBindings.orgId, orgId),
        eq(slackUserBindings.slackTeamId, slackTeamId),
        eq(slackUserBindings.userId, userId),
      ),
    );
  return row?.slackUserId ?? null;
}

/** Batch lookup of verified `(slackUserId -> Hub userId)` bindings for an org & Slack workspace. */
export async function findSlackBindingsBySlackUserIds(
  db: Db,
  orgId: string,
  slackTeamId: string,
  slackUserIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(slackUserIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return new Map();
  const rows = await db
    .select({
      slackUserId: slackUserBindings.slackUserId,
      userId: slackUserBindings.userId,
    })
    .from(slackUserBindings)
    .where(
      and(
        eq(slackUserBindings.orgId, orgId),
        eq(slackUserBindings.slackTeamId, slackTeamId),
        inArray(slackUserBindings.slackUserId, uniqueIds),
      ),
    );
  return new Map(
    rows
      .filter((r): r is { slackUserId: string; userId: string } => r.slackUserId !== null)
      .map((r) => [r.slackUserId, r.userId]),
  );
}

/**
 * Returns active verified Slack user bindings `(slackUserId -> { id, email })` for one org and
 * Slack workspace, plus protected Hub emails and revoked Slack member IDs.
 * When `candidates` is supplied, restricts all DB lookups to those candidate Slack IDs, candidate
 * emails, and optional Hub-email substring query instead of loading org-wide tables.
 */
export async function listSlackTeamIdentityBindings(
  db: Db,
  orgId: string,
  slackTeamId: string,
  candidates?: {
    slackUserIds?: readonly string[];
    emails?: readonly string[];
    emailQuery?: string;
  },
): Promise<{
  bySlackUserId: Map<string, { id: string; email: string }>;
  protectedEmails: Set<string>;
  revokedSlackUserIds: Set<string>;
}> {
  const bySlackUserId = new Map<string, { id: string; email: string }>();
  const protectedEmails = new Set<string>();
  const revokedSlackUserIds = new Set<string>();

  if (candidates) {
    const uniqueSlackIds = [...new Set((candidates.slackUserIds ?? []).filter((id) => id.length > 0))];
    const uniqueEmails = [
      ...new Set((candidates.emails ?? []).map((e) => e.trim().toLowerCase()).filter((e) => e.length > 0)),
    ];
    const q = (candidates.emailQuery ?? "").trim().normalize("NFKC").toLowerCase();
    const emailPattern = q.length >= 2 ? `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` : null;

    if (uniqueSlackIds.length > 0 || emailPattern !== null) {
      const boundMatchPred =
        uniqueSlackIds.length > 0 && emailPattern !== null
          ? or(
              inArray(slackUserBindings.slackUserId, uniqueSlackIds),
              sql`lower(normalize(btrim(${users.email}), NFKC)) LIKE ${emailPattern} ESCAPE '\\'`,
            )
          : uniqueSlackIds.length > 0
            ? inArray(slackUserBindings.slackUserId, uniqueSlackIds)
            : sql`lower(normalize(btrim(${users.email}), NFKC)) LIKE ${emailPattern as string} ESCAPE '\\'`;
      const boundRows = await db
        .select({
          slackUserId: slackUserBindings.slackUserId,
          userId: users.id,
          email: users.email,
        })
        .from(slackUserBindings)
        .innerJoin(
          users,
          and(eq(users.orgId, slackUserBindings.orgId), eq(users.id, slackUserBindings.userId)),
        )
        .where(
          and(
            eq(slackUserBindings.orgId, orgId),
            eq(slackUserBindings.slackTeamId, slackTeamId),
            isNotNull(slackUserBindings.slackUserId),
            boundMatchPred,
          ),
        );
      for (const r of boundRows) {
        if (r.slackUserId !== null) {
          bySlackUserId.set(r.slackUserId, { id: r.userId, email: r.email });
        }
        protectedEmails.add(r.email.toLowerCase());
      }
    }

    if (uniqueEmails.length > 0) {
      const protectedRows = await db
        .select({
          email: users.email,
          oidcIssuer: users.oidcIssuer,
          bindingTeamId: slackUserBindings.slackTeamId,
        })
        .from(users)
        .leftJoin(
          slackUserBindings,
          and(
            eq(slackUserBindings.orgId, users.orgId),
            eq(slackUserBindings.userId, users.id),
            eq(slackUserBindings.slackTeamId, slackTeamId),
          ),
        )
        .where(
          and(
            eq(users.orgId, orgId),
            inArray(users.email, uniqueEmails),
            or(isNotNull(users.oidcIssuer), isNotNull(slackUserBindings.slackTeamId)),
          ),
        );
      for (const r of protectedRows) {
        protectedEmails.add(r.email.toLowerCase());
      }
    }

    if (uniqueSlackIds.length > 0) {
      const revokedRows = await db
        .select({ slackUserId: slackRevokedIdentities.slackUserId })
        .from(slackRevokedIdentities)
        .where(
          and(
            eq(slackRevokedIdentities.orgId, orgId),
            eq(slackRevokedIdentities.slackTeamId, slackTeamId),
            inArray(slackRevokedIdentities.slackUserId, uniqueSlackIds),
          ),
        );
      for (const r of revokedRows) {
        revokedSlackUserIds.add(r.slackUserId);
      }
    }

    return { bySlackUserId, protectedEmails, revokedSlackUserIds };
  }

  const boundRows = await db
    .select({
      slackUserId: slackUserBindings.slackUserId,
      userId: users.id,
      email: users.email,
    })
    .from(slackUserBindings)
    .innerJoin(users, and(eq(users.orgId, slackUserBindings.orgId), eq(users.id, slackUserBindings.userId)))
    .where(and(eq(slackUserBindings.orgId, orgId), eq(slackUserBindings.slackTeamId, slackTeamId)));

  const oidcRows = await db
    .select({ email: users.email })
    .from(users)
    .where(and(eq(users.orgId, orgId), isNotNull(users.oidcIssuer)));

  const revokedRows = await db
    .select({ slackUserId: slackRevokedIdentities.slackUserId })
    .from(slackRevokedIdentities)
    .where(and(eq(slackRevokedIdentities.orgId, orgId), eq(slackRevokedIdentities.slackTeamId, slackTeamId)));

  for (const r of revokedRows) {
    revokedSlackUserIds.add(r.slackUserId);
  }
  for (const r of boundRows) {
    if (r.slackUserId !== null) {
      bySlackUserId.set(r.slackUserId, { id: r.userId, email: r.email });
    }
    protectedEmails.add(r.email.toLowerCase());
  }
  for (const r of oidcRows) {
    protectedEmails.add(r.email.toLowerCase());
  }
  return { bySlackUserId, protectedEmails, revokedSlackUserIds };
}

export const MAX_PENDING_OIDC_TX_PER_BROWSER = 16;

export interface OidcTransactionRecord {
  nonce: string;
  codeVerifier: string;
  nextPath: string;
  issuer: string | null;
  clientId: string | null;
  /** Exact PostgreSQL `timestamptz::text` creation timestamp (microsecond precision). */
  createdAtPg: string;
}

/**
 * Persists a bounded, short-lived OIDC sign-in transaction keyed by `stateHash` and bound to
 * `browserIdHash`, pruning expired rows and capping active transactions per browser.
 */
/** Global cap on live pending OIDC transactions across all browsers (prevents unbounded storage growth). */
export const MAX_GLOBAL_PENDING_OIDC_TX = 2_000;
/** Per-source cap on live pending OIDC transactions so one source's abandoned logins cannot starve others. */
export const MAX_PENDING_OIDC_TX_PER_SOURCE = 32;
/** Bounded batch size for expired OIDC transaction cleanup per login request. */
const OIDC_TX_CLEANUP_BATCH = 100;

export class OidcLoginOverloadedError extends Error {
  constructor() {
    super("too many pending sign-in attempts; try again shortly");
    this.name = "OidcLoginOverloadedError";
  }
}

export async function createOidcTransaction(
  db: Db,
  input: {
    stateHash: string;
    browserIdHash: string;
    /** Hashed client source (e.g. normalized IP / IPv6 /64) for per-source admission control. */
    sourceHash?: string | null;
    nonce: string;
    codeVerifier: string;
    nextPath: string;
    issuer?: string | null;
    clientId?: string | null;
    expiresAt: Date;
    /** Test seam to lower the global pending-transaction cap. */
    maxGlobalPending?: number;
    /** Test seam to lower the per-source pending-transaction cap. */
    maxPerSource?: number;
    /** Fixed cookie slot indices (`0..15`) already occupied in the incoming browser cookie jar. */
    occupiedSlots?: Array<number | { slot: number; exp: number; stateHashPrefix?: string }>;
    /**
     * Whether the incoming `/auth/login` request already carried a valid signed browser-binding
     * cookie. Cookie-less requests generate a fresh `browserId` and MUST obtain a slot unused by
     * any active row for `effectiveSourceHash`, returning `OidcLoginOverloadedError` (HTTP 429)
     * rather than colliding with a simultaneous empty-jar start when all 16 slots are saturated.
     */
    hasExistingBrowserCookie?: boolean;
  },
): Promise<{ evictedStateHashes: string[]; cookieSlot: number }> {
  const maxGlobal = Math.max(1, input.maxGlobalPending ?? MAX_GLOBAL_PENDING_OIDC_TX);
  const maxPerSource = Math.max(1, input.maxPerSource ?? Math.min(MAX_PENDING_OIDC_TX_PER_SOURCE, maxGlobal));
  const effectiveSourceHash = input.sourceHash ?? input.browserIdHash;
  return db.transaction(async (tx) => {
    const evictedStateHashes: string[] = [];
    // Serialize admission + bounded expired cleanup + per-source/per-browser caps so concurrent
    // cookie-less floods from one source cannot exhaust capacity for independent browsers.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('oidc-tx-global'::text, 0))`);
    await tx.execute(
      sql`DELETE FROM ${oidcTransactions}
          WHERE ${oidcTransactions.stateHash} IN (
            SELECT ${oidcTransactions.stateHash} FROM ${oidcTransactions}
            WHERE ${oidcTransactions.expiresAt} <= clock_timestamp()
            ORDER BY ${oidcTransactions.expiresAt} ASC
            LIMIT ${OIDC_TX_CLEANUP_BATCH}
          )`,
    );

    const browserActive = await tx
      .select({ stateHash: oidcTransactions.stateHash, cookieSlot: oidcTransactions.cookieSlot })
      .from(oidcTransactions)
      .where(
        and(
          eq(oidcTransactions.browserIdHash, input.browserIdHash),
          gt(oidcTransactions.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .orderBy(desc(oidcTransactions.createdAt), desc(oidcTransactions.stateHash));

    // When this exact cookie-bound browser is already at its per-browser tab cap, evict its own
    // oldest overflow BEFORE checking destination source & global occupancy. If the browser stayed
    // on the same source, eviction frees a slot on that source; if it roamed to a different source
    // already at `maxPerSource`, the check below still rejects the overflow (and throwing rolls
    // back the eviction cleanly).
    let remainingBrowserActive = browserActive;
    if (browserActive.length >= MAX_PENDING_OIDC_TX_PER_BROWSER) {
      const overflow = browserActive.slice(MAX_PENDING_OIDC_TX_PER_BROWSER - 1).map((r) => r.stateHash);
      if (overflow.length > 0) {
        await tx.delete(oidcTransactions).where(inArray(oidcTransactions.stateHash, overflow));
        evictedStateHashes.push(...overflow);
        remainingBrowserActive = browserActive.slice(0, MAX_PENDING_OIDC_TX_PER_BROWSER - 1);
      }
    }
    const sourceActive = await tx
      .select({
        cookieSlot: oidcTransactions.cookieSlot,
        createdAt: oidcTransactions.createdAt,
        stateHash: oidcTransactions.stateHash,
      })
      .from(oidcTransactions)
      .where(
        and(
          sql`COALESCE(${oidcTransactions.sourceHash}, ${oidcTransactions.browserIdHash}) = ${effectiveSourceHash}`,
          gt(oidcTransactions.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .orderBy(asc(oidcTransactions.createdAt), asc(oidcTransactions.stateHash));
    const sourceCount = sourceActive.length;
    if (sourceCount >= maxPerSource) {
      throw new OidcLoginOverloadedError();
    }
    // Coordinate the EXACT fixed cookie slot (`0..MAX_PENDING_OIDC_TX_PER_BROWSER-1`) that the
    // route will emit under the shared `oidc-tx-global` advisory lock across ALL Hub replicas.
    // Query global slot occupancy/recency across ALL sources so simultaneous empty-jar logins
    // routed through different proxy peers (`sourceHash`) still reserve distinct slots, and check
    // which jar-slot state prefixes are still live in Postgres so already-consumed callback slots
    // are reused before evicting a live tab.
    const evictedPrefixSet = new Set(evictedStateHashes.map((h) => h.slice(0, 16)));
    const rawJarEntries: Array<{ slot: number; exp: number; sh?: string }> = [];
    const jarPrefixesToCheck: string[] = [];
    for (const item of input.occupiedSlots ?? []) {
      const slot = typeof item === "number" ? item : item.slot;
      const exp = typeof item === "number" ? Number.POSITIVE_INFINITY : item.exp;
      const sh = typeof item === "number" ? undefined : item.stateHashPrefix;
      if (sh && evictedPrefixSet.has(sh)) continue;
      if (Number.isInteger(slot) && slot >= 0 && slot < MAX_PENDING_OIDC_TX_PER_BROWSER) {
        rawJarEntries.push({ slot, exp, ...(sh ? { sh } : {}) });
        if (sh) jarPrefixesToCheck.push(sh);
      }
    }
    const liveJarPrefixes = new Set<string>();
    if (jarPrefixesToCheck.length > 0) {
      const liveRows = await tx
        .select({ sh: sql<string>`left(${oidcTransactions.stateHash}, 16)` })
        .from(oidcTransactions)
        .where(
          and(
            gt(oidcTransactions.expiresAt, sql`clock_timestamp()`),
            inArray(sql`left(${oidcTransactions.stateHash}, 16)`, jarPrefixesToCheck),
          ),
        );
      for (const r of liveRows) {
        if (typeof r.sh === "string") liveJarPrefixes.add(r.sh);
      }
    }
    const remainingJarSlots: Array<{ slot: number; exp: number }> = [];
    const jarSlotSet = new Set<number>();
    for (const entry of rawJarEntries) {
      // If a canonical slot carries a state-hash prefix (`sh`) whose transaction has already been
      // consumed or expired in Postgres, treat that slot as free rather than blocking reuse.
      if (entry.sh && !liveJarPrefixes.has(entry.sh)) continue;
      if (!jarSlotSet.has(entry.slot)) {
        jarSlotSet.add(entry.slot);
        remainingJarSlots.push({ slot: entry.slot, exp: entry.exp });
      }
    }
    const sourceSlotSet = new Set<number>();
    for (const row of sourceActive) {
      if (
        typeof row.cookieSlot === "number" &&
        row.cookieSlot >= 0 &&
        row.cookieSlot < MAX_PENDING_OIDC_TX_PER_BROWSER
      ) {
        sourceSlotSet.add(row.cookieSlot);
      }
    }
    const browserSlotSet = new Set<number>();
    for (const row of remainingBrowserActive) {
      if (
        typeof row.cookieSlot === "number" &&
        row.cookieSlot >= 0 &&
        row.cookieSlot < MAX_PENDING_OIDC_TX_PER_BROWSER
      ) {
        browserSlotSet.add(row.cookieSlot);
      }
    }
    const globalSlotStats = new Map<
      number,
      { lastUsedMs: number; lastUsedOtherSourceMs: number; lastEmptyJarMs: number; activeCount: number }
    >();
    const [dbNowRow] = await tx
      .select({ now: sql<Date | string>`clock_timestamp()` })
      .from(sql`(SELECT 1) AS _now`);
    const dbNowMs =
      dbNowRow?.now instanceof Date
        ? dbNowRow.now.getTime()
        : typeof dbNowRow?.now === "string"
          ? Date.parse(dbNowRow.now)
          : Date.now();
    const globalSlotRows = await tx
      .select({
        cookieSlot: oidcTransactions.cookieSlot,
        lastUsed: sql<Date | string | null>`max(${oidcTransactions.createdAt})`,
        lastUsedOtherSource: sql<
          Date | string | null
        >`max(${oidcTransactions.createdAt}) FILTER (WHERE COALESCE(${oidcTransactions.sourceHash}, ${oidcTransactions.browserIdHash}) <> ${effectiveSourceHash})`,
        lastEmptyJar: sql<
          Date | string | null
        >`max(${oidcTransactions.createdAt}) FILTER (WHERE ${oidcTransactions.emptyJar})`,
        activeCount: sql<number>`count(*)`.mapWith(Number),
      })
      .from(oidcTransactions)
      .where(
        and(
          gt(oidcTransactions.expiresAt, sql`clock_timestamp()`),
          sql`${oidcTransactions.cookieSlot} IS NOT NULL`,
        ),
      )
      .groupBy(oidcTransactions.cookieSlot);
    const parseDbTimeMs = (raw: Date | string | null | undefined): number => {
      const ms =
        raw instanceof Date
          ? raw.getTime()
          : typeof raw === "string"
            ? Date.parse(raw)
            : Number.NEGATIVE_INFINITY;
      return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
    };
    for (const row of globalSlotRows) {
      if (
        typeof row.cookieSlot === "number" &&
        row.cookieSlot >= 0 &&
        row.cookieSlot < MAX_PENDING_OIDC_TX_PER_BROWSER
      ) {
        globalSlotStats.set(row.cookieSlot, {
          lastUsedMs: parseDbTimeMs(row.lastUsed),
          lastUsedOtherSourceMs: parseDbTimeMs(row.lastUsedOtherSource),
          lastEmptyJarMs: parseDbTimeMs(row.lastEmptyJar),
          activeCount: Number.isFinite(row.activeCount) ? row.activeCount : 0,
        });
      }
    }
    // Reserve every newly allocated slot for a short HTTP response-delivery window (`5s`) so:
    // - Empty-jar starts honor recent allocations from BOTH empty-jar AND cookie-carrying starts
    //   (preventing collision in either arrival order when a busy peer holds slots 0..14 and
    //   another peer allocates slot 15), and
    // - Cookie-carrying starts prefer slots free of any recent empty-jar reservation before
    //   sharing slots on a busy source.
    const SLOT_RESPONSE_RESERVATION_MS = 5_000;
    const isRecentlyAllocated = (slot: number): boolean => {
      const stat = globalSlotStats.get(slot);
      return (
        stat !== undefined &&
        stat.activeCount > 0 &&
        Number.isFinite(stat.lastUsedMs) &&
        Number.isFinite(dbNowMs) &&
        dbNowMs - stat.lastUsedMs < SLOT_RESPONSE_RESERVATION_MS
      );
    };
    const isRecentlyEmptyJarReserved = (slot: number): boolean => {
      const stat = globalSlotStats.get(slot);
      return (
        stat !== undefined &&
        Number.isFinite(stat.lastEmptyJarMs) &&
        Number.isFinite(dbNowMs) &&
        dbNowMs - stat.lastEmptyJarMs < SLOT_RESPONSE_RESERVATION_MS
      );
    };
    const pickBestGlobalSlot = (candidates: number[]): number => {
      if (candidates.length === 0) return -1;
      let best = candidates[0] as number;
      let bestStat = globalSlotStats.get(best) ?? { lastUsedMs: Number.NEGATIVE_INFINITY, activeCount: 0 };
      for (let i = 1; i < candidates.length; i++) {
        const cand = candidates[i] as number;
        const stat = globalSlotStats.get(cand) ?? { lastUsedMs: Number.NEGATIVE_INFINITY, activeCount: 0 };
        if (
          stat.lastUsedMs < bestStat.lastUsedMs ||
          (stat.lastUsedMs === bestStat.lastUsedMs && stat.activeCount < bestStat.activeCount) ||
          (stat.lastUsedMs === bestStat.lastUsedMs &&
            stat.activeCount === bestStat.activeCount &&
            cand < best)
        ) {
          best = cand;
          bestStat = stat;
        }
      }
      return best;
    };
    const allSlots = Array.from({ length: MAX_PENDING_OIDC_TX_PER_BROWSER }, (_, s) => s);
    // 1. Ideal: free in the browser's live jar, this browser's active DB rows (across all sources),
    //    this source's active rows, AND not allocated within the recent response-delivery window so
    //    parallel starts across busy/distinct proxy peers never collide in either allocation order.
    let cookieSlot = pickBestGlobalSlot(
      allSlots.filter(
        (s) =>
          !jarSlotSet.has(s) && !browserSlotSet.has(s) && !sourceSlotSet.has(s) && !isRecentlyAllocated(s),
      ),
    );
    if (cookieSlot === -1 && input.hasExistingBrowserCookie === false) {
      const sourceFree = allSlots.filter(
        (s) => !jarSlotSet.has(s) && !browserSlotSet.has(s) && !sourceSlotSet.has(s),
      );
      const otherSourceRecentSlots = allSlots.filter((s) => {
        const stat = globalSlotStats.get(s);
        return (
          stat !== undefined &&
          Number.isFinite(stat.lastUsedOtherSourceMs) &&
          Number.isFinite(dbNowMs) &&
          dbNowMs - stat.lastUsedOtherSourceMs < SLOT_RESPONSE_RESERVATION_MS
        );
      }).length;
      // Reject with retryable 429 when:
      // - This source already occupies all 16 slots (`sourceFree.length === 0`), OR
      // - Other sources have NOT saturated all 16 slots globally (meaning this source itself holds
      //   the remaining slots — e.g. Peer B occupies 0..14 while Peer A just allocated slot 15!).
      // Only when external sources have saturated all 16 slots globally within the window do we
      // fall back to global LRU among `sourceFree` so an external 16-slot flood can never DoS
      // independent sources (including concurrent empty-jar tabs from a clean source).
      if (sourceFree.length === 0 || otherSourceRecentSlots < MAX_PENDING_OIDC_TX_PER_BROWSER) {
        throw new OidcLoginOverloadedError();
      }
      cookieSlot = pickBestGlobalSlot(sourceFree);
    }
    if (cookieSlot === -1) {
      // 1b. Cookie-carrying browser on a busy shared source: prefer any slot free in this
      //     browser's live jar and DB rows that is NOT reserved by an in-flight empty-jar start
      //     (so a cookie-carrying tab on Peer B never overwrites an in-flight empty-jar slot
      //     reserved through Peer A when Peer B already holds slots 0..14 from other browsers).
      cookieSlot = pickBestGlobalSlot(
        allSlots.filter(
          (s) => !jarSlotSet.has(s) && !browserSlotSet.has(s) && !isRecentlyEmptyJarReserved(s),
        ),
      );
    }
    if (cookieSlot === -1) {
      // 2a. Cookie-carrying browser fallback when every jar/browser-free slot is reserved:
      //     prefer slots free in jar, browser, and this source.
      cookieSlot = pickBestGlobalSlot(
        allSlots.filter((s) => !jarSlotSet.has(s) && !browserSlotSet.has(s) && !sourceSlotSet.has(s)),
      );
    }
    if (cookieSlot === -1) {
      // 2b. Cookie-carrying browser on a busy shared source: free in jar and this browser's rows.
      cookieSlot = pickBestGlobalSlot(allSlots.filter((s) => !jarSlotSet.has(s) && !browserSlotSet.has(s)));
    }
    if (cookieSlot === -1) {
      // 3. Free in this browser's live jar.
      cookieSlot = pickBestGlobalSlot(allSlots.filter((s) => !jarSlotSet.has(s)));
    }
    if (cookieSlot === -1) {
      // 4. All 16 live jar slots are occupied across multiple browser groups: reuse the oldest live jar slot.
      let oldestSlot = 0;
      let oldestExp = Number.POSITIVE_INFINITY;
      for (const entry of remainingJarSlots) {
        if (entry.exp < oldestExp || (entry.exp === oldestExp && entry.slot < oldestSlot)) {
          oldestExp = entry.exp;
          oldestSlot = entry.slot;
        }
      }
      cookieSlot = oldestSlot;
    }
    const [countRow] = await tx
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(oidcTransactions)
      .where(gt(oidcTransactions.expiresAt, sql`clock_timestamp()`));
    if ((countRow?.n ?? 0) >= maxGlobal) {
      // Fair-share admission: if global storage is full and a brand-new independent source
      // (0 live rows) arrives, evict one oldest abandoned row from the heaviest offending
      // source holding > 1 live rows rather than denying the independent browser.
      let freed = false;
      if (sourceCount === 0) {
        const evicted = await tx.execute(
          sql`DELETE FROM oidc_transactions
              WHERE state_hash = (
                SELECT t.state_hash
                FROM oidc_transactions t
                WHERE t.expires_at > clock_timestamp()
                  AND COALESCE(t.source_hash, t.browser_id_hash) = (
                    SELECT COALESCE(source_hash, browser_id_hash)
                    FROM oidc_transactions
                    WHERE expires_at > clock_timestamp()
                    GROUP BY COALESCE(source_hash, browser_id_hash)
                    HAVING count(*) > 1
                    ORDER BY count(*) DESC, min(created_at) ASC
                    LIMIT 1
                  )
                ORDER BY t.created_at ASC, t.state_hash ASC
                LIMIT 1
              )
              RETURNING state_hash`,
        );
        freed = evicted.length > 0;
      }
      if (!freed) {
        throw new OidcLoginOverloadedError();
      }
    }

    await tx.insert(oidcTransactions).values({
      stateHash: input.stateHash,
      browserIdHash: input.browserIdHash,
      sourceHash: effectiveSourceHash,
      cookieSlot,
      emptyJar: input.hasExistingBrowserCookie === false,
      nonce: input.nonce,
      codeVerifier: input.codeVerifier,
      nextPath: input.nextPath,
      issuer: input.issuer ?? null,
      clientId: input.clientId ?? null,
      createdAt: sql`clock_timestamp()`,
      expiresAt: input.expiresAt,
    });
    const active = await tx
      .select({ stateHash: oidcTransactions.stateHash })
      .from(oidcTransactions)
      .where(eq(oidcTransactions.browserIdHash, input.browserIdHash))
      .orderBy(desc(oidcTransactions.createdAt), desc(oidcTransactions.stateHash));
    if (active.length > MAX_PENDING_OIDC_TX_PER_BROWSER) {
      const overflow = active.slice(MAX_PENDING_OIDC_TX_PER_BROWSER).map((r) => r.stateHash);
      await tx.delete(oidcTransactions).where(inArray(oidcTransactions.stateHash, overflow));
      evictedStateHashes.push(...overflow);
    }
    return { evictedStateHashes, cookieSlot };
  });
}

async function recordOidcSubjectDenialWatermarkTx(
  tx: Executor,
  orgId: string,
  issuer: string,
  subject: string,
): Promise<void> {
  await tx
    .insert(oidcSubjectWatermarks)
    .values({
      orgId,
      oidcIssuer: issuer,
      oidcSub: subject,
      lastDeniedAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    })
    .onConflictDoUpdate({
      target: [oidcSubjectWatermarks.orgId, oidcSubjectWatermarks.oidcIssuer, oidcSubjectWatermarks.oidcSub],
      set: {
        lastDeniedAt: sql`GREATEST(clock_timestamp(), COALESCE(${oidcSubjectWatermarks.lastDeniedAt}, '-infinity'::timestamptz) + interval '1 microsecond')`,
        updatedAt: sql`clock_timestamp()`,
      },
    });
}

async function recordOidcSubjectSuccessWatermarkTx(
  tx: Executor,
  orgId: string,
  issuer: string,
  subject: string,
  successAtPg?: string | null,
): Promise<void> {
  const successExpr = successAtPg ? sql`${successAtPg}::timestamptz` : sql`clock_timestamp()`;
  await tx
    .insert(oidcSubjectWatermarks)
    .values({
      orgId,
      oidcIssuer: issuer,
      oidcSub: subject,
      lastSucceededAt: successExpr,
      updatedAt: sql`clock_timestamp()`,
    })
    .onConflictDoUpdate({
      target: [oidcSubjectWatermarks.orgId, oidcSubjectWatermarks.oidcIssuer, oidcSubjectWatermarks.oidcSub],
      set: {
        lastSucceededAt: sql`GREATEST(${successExpr}, COALESCE(${oidcSubjectWatermarks.lastSucceededAt}, '-infinity'::timestamptz))`,
        updatedAt: sql`clock_timestamp()`,
      },
    });
}

async function revokeUserCredentialsTx(
  tx: Executor,
  orgId: string,
  userId: string,
  extraSet: { email?: string } = {},
): Promise<void> {
  await tx
    .update(users)
    .set({
      signedInAt: null,
      sessionGeneration: sql`${users.sessionGeneration} + 1`,
      oidcDeniedAt: sql`GREATEST(clock_timestamp(), COALESCE(${users.oidcDeniedAt}, '-infinity'::timestamptz) + interval '1 microsecond')`,
      ...(extraSet.email ? { email: extraSet.email } : {}),
    })
    .where(and(eq(users.orgId, orgId), eq(users.id, userId)));

  const userAgents = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), eq(agents.userId, userId)));
  if (userAgents.length > 0) {
    await tx
      .update(agentTokens)
      .set({ revokedAt: sql`now()` })
      .where(
        and(
          eq(agentTokens.orgId, orgId),
          inArray(
            agentTokens.agentId,
            userAgents.map((a) => a.id),
          ),
          isNull(agentTokens.revokedAt),
        ),
      );
  }

  // Cancel any already-approved CLI device logins waiting to be polled so they cannot mint a
  // fresh 90-day token after revocation or subsequent recovery.
  await tx
    .update(cliDeviceCodes)
    .set({ status: "denied", resolvedAt: sql`now()` })
    .where(
      and(
        eq(cliDeviceCodes.orgId, orgId),
        eq(cliDeviceCodes.approvedByUserId, userId),
        eq(cliDeviceCodes.status, "approved"),
      ),
    );
}

/**
 * Records that an already-bound OIDC subject returned from the IdP with a verified disallowed
 * email/domain: clears `signed_in_at`, bumps `session_generation` (permanently invalidating
 * pre-denial browser cookies and OAuth grants), updates stored `email` when non-colliding,
 * revokes all active delegated agent tokens and approved device codes, and writes a denial audit row.
 */
export async function recordOidcSubjectDisallowedResult(
  db: Db,
  input: {
    orgId: string;
    issuer: string;
    subject: string;
    email?: string | null;
    reason?: string;
    /** PostgreSQL `timestamptz::text` captured right after verified denial evidence was received. */
    evidenceObservedAtPg?: string | null;
  },
): Promise<{ revoked: boolean; staleAfterSuccess: boolean }> {
  const { issuer, subject } = input;
  if (
    typeof issuer !== "string" ||
    issuer.length === 0 ||
    issuer.length > 512 ||
    UNICODE_CONTROL_RE.test(issuer) ||
    !isValidOidcSubject(subject)
  ) {
    return { revoked: false, staleAfterSuccess: false };
  }
  let normalizedEmail: string | null = null;
  if (input.email) {
    try {
      normalizedEmail = normalizeEmail(input.email);
    } catch {
      normalizedEmail = null;
    }
  }
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`oidc-signin:${input.orgId}`}::text, 0))`,
    );
    // If verified provider evidence for this denial was observed BEFORE a newer verified sign-in
    // already committed for `(org, issuer, sub)`, ignore the delayed old denial so recovery
    // credentials are never invalidated by out-of-order callbacks. Conversely, a genuinely new
    // denial observed AFTER recovery (even through an earlier-started OIDC transaction!) still
    // revokes credentials.
    if (input.evidenceObservedAtPg) {
      const [watermark] = await tx
        .select({
          succeededAfterEvidence: sql<boolean>`(${oidcSubjectWatermarks.lastSucceededAt} IS NOT NULL AND ${oidcSubjectWatermarks.lastSucceededAt} > ${input.evidenceObservedAtPg}::timestamptz)`,
        })
        .from(oidcSubjectWatermarks)
        .where(
          and(
            eq(oidcSubjectWatermarks.orgId, input.orgId),
            eq(oidcSubjectWatermarks.oidcIssuer, issuer),
            eq(oidcSubjectWatermarks.oidcSub, subject),
          ),
        );
      if (watermark?.succeededAfterEvidence) {
        return { revoked: false, staleAfterSuccess: true };
      }
    }
    // Always persist the subject-level denial watermark even when no `users` row exists yet so an
    // older overlapping callback cannot subsequently create this account or claim an invitation.
    await recordOidcSubjectDenialWatermarkTx(tx, input.orgId, issuer, subject);
    const [bySubject] = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(and(eq(users.orgId, input.orgId), eq(users.oidcIssuer, issuer), eq(users.oidcSub, subject)));
    if (!bySubject) return { revoked: false, staleAfterSuccess: false };

    let emailUpdated = false;
    let shouldTryEmailUpdate = false;
    if (normalizedEmail && normalizedEmail !== bySubject.email) {
      const [collision] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.orgId, input.orgId), eq(users.email, normalizedEmail)));
      shouldTryEmailUpdate = !collision || collision.id === bySubject.id;
    }
    if (shouldTryEmailUpdate && normalizedEmail) {
      try {
        await tx.transaction(async (sp) => {
          await revokeUserCredentialsTx(sp, input.orgId, bySubject.id, { email: normalizedEmail });
        });
        emailUpdated = true;
      } catch (err) {
        if (!isPgUniqueViolation(err, "users_org_email_unique")) throw err;
        // Another concurrent transaction (e.g. an item-grant invitation) claimed `normalizedEmail`
        // between our pre-check and UPDATE. The savepoint rolled back only the failed rename, so
        // commit the full credential revocation and audit using the existing stored email.
        await revokeUserCredentialsTx(tx, input.orgId, bySubject.id, {});
      }
    } else {
      await revokeUserCredentialsTx(tx, input.orgId, bySubject.id, {});
    }

    await writeAudit(tx, {
      orgId: input.orgId,
      actorUserId: bySubject.id,
      action: "user.sign_in",
      outcome: "denied",
      reason: input.reason ?? "oidc_email_domain_disallowed",
      detail: { userId: bySubject.id, emailUpdated },
    });
    return { revoked: true, staleAfterSuccess: false };
  });
}

export async function recordOidcSubjectDisallowed(
  db: Db,
  input: {
    orgId: string;
    issuer: string;
    subject: string;
    email?: string | null;
    reason?: string;
    evidenceObservedAtPg?: string | null;
  },
): Promise<boolean> {
  const res = await recordOidcSubjectDisallowedResult(db, input);
  return res.revoked;
}

/**
 * Atomically consumes the single unexpired OIDC transaction matching `(stateHash, browserIdHash)`.
 * Leaves sibling concurrent transactions for the same browser untouched and reports whether any
 * unexpired transactions still remain for `browserIdHash`.
 */
export async function consumeOidcTransaction(
  db: Db,
  input: { stateHash: string; browserIdHash: string },
): Promise<{ tx: OidcTransactionRecord | null; hasRemaining: boolean }> {
  return db.transaction(async (tx) => {
    const [consumed] = await tx
      .delete(oidcTransactions)
      .where(
        and(
          eq(oidcTransactions.stateHash, input.stateHash),
          eq(oidcTransactions.browserIdHash, input.browserIdHash),
          gt(oidcTransactions.expiresAt, sql`now()`),
        ),
      )
      .returning({
        nonce: oidcTransactions.nonce,
        codeVerifier: oidcTransactions.codeVerifier,
        nextPath: oidcTransactions.nextPath,
        issuer: oidcTransactions.issuer,
        clientId: oidcTransactions.clientId,
        createdAtPg: sql<string>`${oidcTransactions.createdAt}::text`,
      });
    const [remaining] = await tx
      .select({ stateHash: oidcTransactions.stateHash })
      .from(oidcTransactions)
      .where(
        and(
          eq(oidcTransactions.browserIdHash, input.browserIdHash),
          gt(oidcTransactions.expiresAt, sql`now()`),
        ),
      )
      .limit(1);
    return {
      tx: consumed ?? null,
      hasRemaining: remaining !== undefined,
    };
  });
}
