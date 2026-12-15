import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { v5 as uuidv5 } from "uuid";
import { type AgentPrincipal, resolveActor, SCOPES, type Scope, type UserPrincipal } from "../access.js";
import { actorFields, deny, runAudited, writeAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import { agents, agentTokens, oauthAuthCodes, users } from "../db/schema.js";
import { ForbiddenError, InvalidError, NotFoundError } from "../errors.js";
import { legacyId, newId, normalizeId, uuidToUlid } from "../ids.js";
import {
  type FeatureFlagMap,
  getOrgFeatureOverrides,
  lockOrgFeatureFlagSharedTx,
  resolveFeatureFlags,
} from "./feature-flags.js";

// Raw token format: `aht.<token id>.<secret>` where secret is 32 random bytes, base64url.
// Only SHA-256(raw token) is stored. The token id lets us find the row, then the hash is
// compared in constant time.
const TOKEN_PATTERN = /^aht\.([A-Za-z0-9_-]{26,40})\.([A-Za-z0-9_-]{43})$/;

export type TokenResource = "mcp" | "cli";

export interface CreateAgentTokenInput {
  name: string;
  scopes: Scope[];
  expiresAt?: Date | null;
  kind: "delegated" | "service";
  /** Optional protected-resource audience binding ("mcp" or "cli") for OAuth-issued tokens. */
  resource?: TokenResource | null;
  /**
   * Canonical OIDC issuer active when minting this token.
   * - `string`: requires the user to have a live sign-in under that exact issuer and stamps it on `agent_tokens`.
   * - `null`: explicitly stamps NULL (e.g., dev-mode token that must NEVER be accepted after OIDC cutover).
   * - `undefined`: inherits `person.oidcIssuer` when the user has a live OIDC sign-in, else `null`.
   */
  issuedOidcIssuer?: string | null;
  /** When set, verifies the creating user's session generation under a row lock inside the write tx. */
  expectedSessionGen?: number;
  /** When set, verifies the creating user's live email domain under a row lock inside the write tx. */
  isEmailAllowed?: (email: string) => boolean;
  /** When set, re-verifies the org's live `agent_tokens` flag under the feature lock inside the write tx. */
  requireAgentTokensEnabled?: { defaults: FeatureFlagMap };
}

export interface CreatedAgentToken {
  /** Shown once. Not recoverable afterwards. */
  rawToken: string;
  tokenId: string;
  agentId: string;
  kind: "delegated" | "service";
  scopes: Scope[];
  expiresAt: Date | null;
}

function hashToken(raw: string): Buffer {
  return createHash("sha256").update(raw, "utf8").digest();
}

/** Reuse a delegated agent per verified Access user and client surface without minting a Hub token. */
export async function resolveAccessAgent(
  db: Db,
  orgId: string,
  userId: string,
  client: "mcp" | "cli",
): Promise<AgentPrincipal> {
  const namespace = `artifact-hub:${client}:cloudflare-access:`;
  const legacyAgentId = uuidToUlid(uuidv5(namespace + legacyId("user", userId), uuidv5.URL));
  const [existing] = await db.select({ id: agents.id }).from(agents).where(eq(agents.id, legacyAgentId));
  // Preserve issued agents and let concurrent first requests converge on one new ID per surface.
  const agentId =
    existing?.id ?? userId.slice(0, 10) + uuidToUlid(uuidv5(namespace + userId, uuidv5.URL)).slice(10);
  await db
    .insert(agents)
    .values({
      id: agentId,
      orgId,
      kind: "delegated",
      userId,
      name: `${client.toUpperCase()} via Cloudflare Access`,
      createdByUserId: userId,
    })
    // Concurrent first requests can race on either the primary key or the
    // (org_id, id) unique index. Both represent the same deterministic agent.
    .onConflictDoNothing();
  return {
    kind: "agent",
    agentId,
    onBehalfOfUserId: userId,
    tokenScopes: ["read", "comment", "publish", "share"],
  };
}

/**
 * Creates an agent (delegated: acts for `user`; service: its own principal, created by `user`)
 * and its first token. The raw token is returned once and never stored.
 */
export async function createAgentToken(
  db: Db,
  user: UserPrincipal,
  input: CreateAgentTokenInput,
): Promise<CreatedAgentToken> {
  if ((user as { kind: string }).kind !== "user") {
    throw new ForbiddenError("only a person can create agent tokens");
  }
  const actor = await resolveActor(db, user);
  const name = input.name?.trim();
  if (!name) throw new InvalidError("name is required");
  if (input.kind !== "delegated" && input.kind !== "service") throw new InvalidError("invalid agent kind");
  const scopes = [...new Set(input.scopes)];
  if (scopes.length === 0) throw new InvalidError("at least one scope is required");
  for (const s of scopes) {
    if (!(SCOPES as readonly string[]).includes(s)) throw new InvalidError(`unknown scope ${s}`);
  }
  if (input.kind === "service" && scopes.includes("audit")) {
    throw new InvalidError("service agent tokens cannot be granted the audit scope");
  }
  const expiresAt = input.expiresAt ?? null;
  if (expiresAt && expiresAt.getTime() <= Date.now()) {
    throw new InvalidError("expiresAt must be in the future");
  }
  const resource = input.resource ?? null;
  if (resource !== null && resource !== "mcp" && resource !== "cli") {
    throw new InvalidError("invalid token resource");
  }

  const agentId = newId("agent");
  const tokenId = newId("token");
  const rawToken = `aht.${tokenId}.${randomBytes(32).toString("base64url")}`;

  await db.transaction(async (tx) => {
    if (input.requireAgentTokensEnabled) {
      await lockOrgFeatureFlagSharedTx(tx, actor.orgId, "agent_tokens");
      const overrides = await getOrgFeatureOverrides(tx, actor.orgId);
      if (!resolveFeatureFlags(input.requireAgentTokensEnabled.defaults, overrides).agent_tokens) {
        throw new ForbiddenError("agent tokens are disabled for this organization");
      }
    }
    const [person] = await tx
      .select({
        id: users.id,
        email: users.email,
        oidcIssuer: users.oidcIssuer,
        oidcSub: users.oidcSub,
        signedInAt: users.signedInAt,
        sessionGeneration: users.sessionGeneration,
      })
      .from(users)
      .where(and(eq(users.orgId, actor.orgId), eq(users.id, actor.userId as string)))
      .for("share");
    const requiredIssuer =
      typeof input.issuedOidcIssuer === "string" && input.issuedOidcIssuer.length > 0
        ? input.issuedOidcIssuer
        : null;
    if (
      !person ||
      (person.oidcIssuer !== null && person.signedInAt === null) ||
      (requiredIssuer !== null &&
        (person.oidcIssuer !== requiredIssuer || person.oidcSub === null || person.signedInAt === null)) ||
      (input.expectedSessionGen !== undefined && person.sessionGeneration !== input.expectedSessionGen) ||
      (input.isEmailAllowed !== undefined && !input.isEmailAllowed(person.email))
    ) {
      throw new ForbiddenError("your sign-in session is no longer valid; sign in again");
    }
    const stampedIssuer =
      input.issuedOidcIssuer !== undefined
        ? requiredIssuer
        : person.oidcIssuer !== null && person.oidcSub !== null && person.signedInAt !== null
          ? person.oidcIssuer
          : null;
    await tx.insert(agents).values({
      id: agentId,
      orgId: actor.orgId,
      kind: input.kind,
      userId: input.kind === "delegated" ? actor.userId : null,
      name,
      createdByUserId: actor.userId as string,
    });
    await tx.insert(agentTokens).values({
      id: tokenId,
      orgId: actor.orgId,
      agentId,
      name,
      tokenHash: hashToken(rawToken).toString("hex"),
      scopes,
      resource,
      issuedOidcIssuer: stampedIssuer,
      expiresAt,
    });
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "token.create",
      outcome: "allowed",
      detail: {
        tokenId,
        agentId,
        agentKind: input.kind,
        scopes,
        ...(resource ? { resource } : {}),
        expiresAt: expiresAt?.toISOString() ?? null,
      },
    });
  });

  return { rawToken, tokenId, agentId, kind: input.kind, scopes, expiresAt };
}

/**
 * Persists a freshly issued OAuth 2.1 authorization grant so `/oauth/token` can atomically
 * consume it with `DELETE ... WHERE expires_at > clock_timestamp() RETURNING`. Any missing,
 * expired, already-consumed, or cleaned-up grant fails closed at redemption.
 */
export async function issueOAuthAuthorizationCode(
  db: Db,
  params: {
    codeHash: string;
    orgId: string;
    codeExpiresAt: Date;
  },
): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(params.codeHash)) {
    throw new InvalidError("invalid authorization code hash");
  }
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      DELETE FROM oauth_auth_codes
      WHERE code_hash IN (
        SELECT code_hash FROM oauth_auth_codes
        WHERE expires_at <= clock_timestamp()
        FOR UPDATE SKIP LOCKED
        LIMIT 100
      )
    `);
    await tx.insert(oauthAuthCodes).values({
      codeHash: params.codeHash,
      orgId: params.orgId,
      expiresAt: params.codeExpiresAt,
    });
  });
}

/**
 * Atomically consumes a pre-issued, unexpired OAuth authorization grant via `DELETE ... RETURNING`
 * and mints the delegated agent token in the same database transaction. Returns `null` if the
 * grant was never issued, already consumed, expired, or pruned by cleanup.
 */
export async function redeemOAuthAuthorizationCode(
  db: Db,
  params: {
    codeHash: string;
    codeExpiresAt: Date;
    user: UserPrincipal;
    input: CreateAgentTokenInput;
    expectedSessionGen?: number;
    isEmailAllowed?: (email: string) => boolean;
    /** Optional admin check re-verified under the user row lock when minting `audit` scope. */
    isAdminAllowed?: (email: string) => boolean;
    /** When set, requires the grant's user to belong to this configured organization ID. */
    expectedOrgId?: string;
    /** When set, re-verifies the org's live `agent_tokens` flag under the feature lock before code consumption. */
    requireAgentTokensEnabled?: { defaults: FeatureFlagMap };
  },
): Promise<CreatedAgentToken | null> {
  if (!/^[0-9a-f]{64}$/.test(params.codeHash)) {
    throw new InvalidError("invalid authorization code hash");
  }
  if ((params.user as { kind: string }).kind !== "user") {
    throw new ForbiddenError("only a person can create agent tokens");
  }
  const actor = await resolveActor(db, params.user);
  const name = params.input.name?.trim();
  if (!name) throw new InvalidError("name is required");
  if (params.input.kind !== "delegated" && params.input.kind !== "service") {
    throw new InvalidError("invalid agent kind");
  }
  const scopes = [...new Set(params.input.scopes)];
  if (scopes.length === 0) throw new InvalidError("at least one scope is required");
  for (const s of scopes) {
    if (!(SCOPES as readonly string[]).includes(s)) throw new InvalidError(`unknown scope ${s}`);
  }
  if (params.input.kind === "service" && scopes.includes("audit")) {
    throw new InvalidError("service agent tokens cannot be granted the audit scope");
  }
  const expiresAt = params.input.expiresAt ?? null;
  if (expiresAt && expiresAt.getTime() <= Date.now()) {
    throw new InvalidError("expiresAt must be in the future");
  }
  const resource = params.input.resource ?? null;
  if (resource !== null && resource !== "mcp" && resource !== "cli") {
    throw new InvalidError("invalid token resource");
  }

  const agentId = newId("agent");
  const tokenId = newId("token");
  const rawToken = `aht.${tokenId}.${randomBytes(32).toString("base64url")}`;

  return db.transaction(async (tx) => {
    if (params.expectedOrgId && actor.orgId !== params.expectedOrgId) {
      return null;
    }
    if (params.requireAgentTokensEnabled) {
      await lockOrgFeatureFlagSharedTx(tx, actor.orgId, "agent_tokens");
      const overrides = await getOrgFeatureOverrides(tx, actor.orgId);
      if (!resolveFeatureFlags(params.requireAgentTokensEnabled.defaults, overrides).agent_tokens) {
        throw new ForbiddenError("agent tokens are disabled for this organization");
      }
    }
    // Canonical lock order: `org-feature-flag` (shared) -> `users` (FOR SHARE) -> `oauth_auth_codes`.
    // Locking `users FOR SHARE` BEFORE consuming the code guarantees any wait on a concurrent
    // user update cannot let an authorization code cross its expiry before redemption.
    const [person] = await tx
      .select({
        id: users.id,
        email: users.email,
        oidcIssuer: users.oidcIssuer,
        oidcSub: users.oidcSub,
        signedInAt: users.signedInAt,
        sessionGeneration: users.sessionGeneration,
      })
      .from(users)
      .where(and(eq(users.orgId, actor.orgId), eq(users.id, actor.userId as string)))
      .for("share");
    const requiredIssuer =
      typeof params.input.issuedOidcIssuer === "string" && params.input.issuedOidcIssuer.length > 0
        ? params.input.issuedOidcIssuer
        : null;
    if (
      !person ||
      (person.oidcIssuer !== null && person.signedInAt === null) ||
      (requiredIssuer !== null &&
        (person.oidcIssuer !== requiredIssuer || person.oidcSub === null || person.signedInAt === null)) ||
      (params.expectedSessionGen !== undefined && person.sessionGeneration !== params.expectedSessionGen) ||
      (params.isEmailAllowed !== undefined && !params.isEmailAllowed(person.email)) ||
      (scopes.includes("audit") &&
        params.isAdminAllowed !== undefined &&
        !params.isAdminAllowed(person.email))
    ) {
      return null;
    }

    // Atomically delete and return the existing, unexpired grant row using PostgreSQL's live
    // clock_timestamp() AND caller's `codeExpiresAt` deadline. Row-level locking on DELETE
    // guarantees at most one concurrent redemption succeeds.
    const consumed = await tx
      .delete(oauthAuthCodes)
      .where(
        and(
          eq(oauthAuthCodes.codeHash, params.codeHash),
          eq(oauthAuthCodes.orgId, actor.orgId),
          gt(oauthAuthCodes.expiresAt, sql`clock_timestamp()`),
          sql`${params.codeExpiresAt.toISOString()}::timestamptz > clock_timestamp()`,
        ),
      )
      .returning({ codeHash: oauthAuthCodes.codeHash });
    if (consumed.length === 0) return null;

    // Prune expired codes non-blockingly (`FOR UPDATE SKIP LOCKED`) so concurrent redemptions
    // sharing an expiry timestamp can never wait on each other's uncommitted deletes (no 40P01).
    await tx.execute(sql`
      DELETE FROM oauth_auth_codes
      WHERE code_hash IN (
        SELECT code_hash FROM oauth_auth_codes
        WHERE expires_at <= clock_timestamp()
        FOR UPDATE SKIP LOCKED
        LIMIT 100
      )
    `);
    const stampedIssuer =
      params.input.issuedOidcIssuer !== undefined
        ? requiredIssuer
        : person.oidcIssuer !== null && person.oidcSub !== null && person.signedInAt !== null
          ? person.oidcIssuer
          : null;

    await tx.insert(agents).values({
      id: agentId,
      orgId: actor.orgId,
      kind: params.input.kind,
      userId: params.input.kind === "delegated" ? actor.userId : null,
      name,
      createdByUserId: actor.userId as string,
    });
    await tx.insert(agentTokens).values({
      id: tokenId,
      orgId: actor.orgId,
      agentId,
      name,
      tokenHash: hashToken(rawToken).toString("hex"),
      scopes,
      resource,
      issuedOidcIssuer: stampedIssuer,
      expiresAt,
    });
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "token.create",
      outcome: "allowed",
      detail: {
        tokenId,
        agentId,
        agentKind: params.input.kind,
        scopes,
        ...(resource ? { resource } : {}),
        expiresAt: expiresAt?.toISOString() ?? null,
      },
    });
    return { rawToken, tokenId, agentId, kind: params.input.kind, scopes, expiresAt };
  });
}

export interface ResolveAgentTokenOptions {
  /** Constrains resolution to one Hub installation's organisation. */
  expectedOrgId?: string;
  /** Enforces protected-resource audience binding when the token carries one. */
  expectedResource?: TokenResource;
  /**
   * When set (in `AUTH_MODE=oidc`), requires the token itself to have been minted under this exact
   * canonical OIDC issuer AND any delegated acting user to still have a live sign-in under it.
   * Prevents dev-mode tokens or retired-IdP tokens from surviving an authentication cutover.
   */
  expectedOidcIssuer?: string | null;
  /** Enforces the active email-domain allowlist against a delegated token's acting user. */
  isEmailAllowed?: (email: string) => boolean;
}

/**
 * Resolves a raw bearer token to an agent principal, or null if it is malformed, unknown,
 * wrong, expired, revoked, belongs to another org, or targets a different protected resource.
 * Refusals of a known token are audited. Updates last_used_at.
 */
export async function resolveAgentToken(
  db: Db,
  rawToken: string,
  opts?: ResolveAgentTokenOptions,
): Promise<AgentPrincipal | null> {
  const presented = hashToken(String(rawToken ?? ""));
  const match = TOKEN_PATTERN.exec(String(rawToken ?? ""));
  if (!match) return null;
  const tokenId = normalizeId(match[1] as string, "token");
  if (!tokenId) return null;

  const whereClause = opts?.expectedOrgId
    ? and(eq(agentTokens.id, tokenId), eq(agentTokens.orgId, opts.expectedOrgId))
    : eq(agentTokens.id, tokenId);

  // Evaluate token & delegated-user eligibility AND update `last_used_at` in ONE transaction using
  // the canonical user-before-token lock order (`users FOR SHARE` -> conditional `UPDATE agent_tokens`)
  // so a concurrent OIDC or token revocation can never commit while a bearer request still succeeds.
  return db.transaction(async (tx) => {
    const [lookup] = await tx
      .select({
        id: agentTokens.id,
        orgId: agentTokens.orgId,
        agentId: agentTokens.agentId,
        agentUserId: agents.userId,
      })
      .from(agentTokens)
      .innerJoin(agents, and(eq(agents.id, agentTokens.agentId), eq(agents.orgId, agentTokens.orgId)))
      .where(whereClause);
    if (!lookup) return null;

    let person:
      | {
          email: string;
          oidcIssuer: string | null;
          oidcSub: string | null;
          signedInAt: Date | null;
        }
      | undefined;
    if (lookup.agentUserId !== null) {
      [person] = await tx
        .select({
          email: users.email,
          oidcIssuer: users.oidcIssuer,
          oidcSub: users.oidcSub,
          signedInAt: users.signedInAt,
        })
        .from(users)
        .where(and(eq(users.id, lookup.agentUserId), eq(users.orgId, lookup.orgId)))
        .for("share");
    }

    const [row] = await tx
      .select({
        id: agentTokens.id,
        orgId: agentTokens.orgId,
        agentId: agentTokens.agentId,
        tokenHash: agentTokens.tokenHash,
        scopes: agentTokens.scopes,
        resource: agentTokens.resource,
        issuedOidcIssuer: agentTokens.issuedOidcIssuer,
        revoked: sql<boolean>`${agentTokens.revokedAt} IS NOT NULL`,
        expired: sql<boolean>`(${agentTokens.expiresAt} IS NOT NULL AND ${agentTokens.expiresAt} <= clock_timestamp())`,
      })
      .from(agentTokens)
      .where(whereClause)
      .for("update");
    if (!row) return null;

    const stored = Buffer.from(row.tokenHash, "hex");
    const ok = stored.length === presented.length && timingSafeEqual(stored, presented);
    const wrongResource =
      opts?.expectedResource !== undefined && row.resource !== null && row.resource !== opts.expectedResource;
    const requiredIssuer =
      typeof opts?.expectedOidcIssuer === "string" && opts.expectedOidcIssuer.length > 0
        ? opts.expectedOidcIssuer
        : null;
    const wrongAuthIssuer =
      requiredIssuer !== null &&
      (row.issuedOidcIssuer !== requiredIssuer ||
        (lookup.agentUserId !== null &&
          (!person ||
            person.oidcIssuer !== requiredIssuer ||
            person.oidcSub === null ||
            person.signedInAt === null)));
    const delegatedUserRevoked =
      lookup.agentUserId !== null && (!person || (person.oidcIssuer !== null && person.signedInAt === null));
    const delegatedUserDisallowed =
      lookup.agentUserId !== null &&
      (!person || (opts?.isEmailAllowed !== undefined && !opts.isEmailAllowed(person.email)));
    const reason = !ok
      ? "bad_secret"
      : row.revoked
        ? "revoked"
        : row.expired
          ? "expired"
          : wrongResource
            ? "wrong_resource"
            : wrongAuthIssuer
              ? "auth_issuer_mismatch"
              : delegatedUserRevoked
                ? "user_revoked"
                : delegatedUserDisallowed
                  ? "user_domain_disallowed"
                  : null;
    if (reason) {
      await writeAudit(tx, {
        orgId: row.orgId,
        actorUserId: lookup.agentUserId,
        actorAgentId: row.agentId,
        action: "token.resolve",
        outcome: "denied",
        reason,
        detail: { tokenId: row.id },
      });
      return null;
    }

    const [touched] = await tx
      .update(agentTokens)
      .set({ lastUsedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(agentTokens.id, row.id),
          isNull(agentTokens.revokedAt),
          sql`(${agentTokens.expiresAt} IS NULL OR ${agentTokens.expiresAt} > clock_timestamp())`,
        ),
      )
      .returning({ id: agentTokens.id });
    if (!touched) {
      await writeAudit(tx, {
        orgId: row.orgId,
        actorUserId: lookup.agentUserId,
        actorAgentId: row.agentId,
        action: "token.resolve",
        outcome: "denied",
        reason: "revoked",
        detail: { tokenId: row.id },
      });
      return null;
    }
    const principal: AgentPrincipal = {
      kind: "agent",
      agentId: row.agentId,
      tokenScopes: row.scopes as Scope[],
      tokenId: row.id,
    };
    if (lookup.agentUserId) principal.onBehalfOfUserId = lookup.agentUserId;
    return principal;
  });
}

/**
 * Revokes a token. Allowed for the person a delegated agent acts for, or the person who
 * created the agent. Anyone else gets NotFound.
 */
export async function revokeAgentToken(db: Db, user: UserPrincipal, tokenId: string): Promise<void> {
  if ((user as { kind: string }).kind !== "user") {
    throw new ForbiddenError("only a person can revoke agent tokens");
  }
  const actor = await resolveActor(db, user);
  await runAudited(db, async (tx) => {
    const [row] = await tx
      .select({
        id: agentTokens.id,
        orgId: agentTokens.orgId,
        agentId: agentTokens.agentId,
        revokedAt: agentTokens.revokedAt,
        agentUserId: agents.userId,
        createdBy: agents.createdByUserId,
      })
      .from(agentTokens)
      .innerJoin(agents, eq(agents.id, agentTokens.agentId))
      .where(eq(agentTokens.id, tokenId))
      .for("update", { of: agentTokens });
    if (
      !row ||
      row.orgId !== actor.orgId ||
      (row.agentUserId !== actor.userId && row.createdBy !== actor.userId)
    ) {
      throw deny(actor, "token.revoke", new NotFoundError("token"), "no_access", {
        detail: { tokenId },
      });
    }
    if (row.revokedAt) return;
    await tx.update(agentTokens).set({ revokedAt: sql`now()` }).where(eq(agentTokens.id, row.id));
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "token.revoke",
      outcome: "allowed",
      detail: { tokenId: row.id, agentId: row.agentId },
    });
  });
}

export interface AgentTokenView {
  id: string;
  name: string;
  agentId: string;
  agentKind: "delegated" | "service";
  scopes: Scope[];
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
}

/**
 * Tokens the person may manage: those of agents acting for them, or created by them.
 * Newest first. Never returns the raw token or its hash.
 */
export async function listAgentTokens(db: Db, user: UserPrincipal): Promise<AgentTokenView[]> {
  if ((user as { kind: string }).kind !== "user") {
    throw new ForbiddenError("only a person can list agent tokens");
  }
  const actor = await resolveActor(db, user);
  const rows = await db
    .select({
      id: agentTokens.id,
      name: agentTokens.name,
      agentId: agentTokens.agentId,
      agentKind: agents.kind,
      scopes: agentTokens.scopes,
      expiresAt: agentTokens.expiresAt,
      revokedAt: agentTokens.revokedAt,
      lastUsedAt: agentTokens.lastUsedAt,
      createdAt: agentTokens.createdAt,
    })
    .from(agentTokens)
    .innerJoin(agents, eq(agents.id, agentTokens.agentId))
    .where(
      and(
        eq(agentTokens.orgId, actor.orgId),
        or(eq(agents.userId, actor.userId as string), eq(agents.createdByUserId, actor.userId as string)),
      ),
    )
    .orderBy(desc(agentTokens.createdAt), desc(agentTokens.id));
  return rows.map((r) => ({ ...r, scopes: r.scopes as Scope[] }));
}
