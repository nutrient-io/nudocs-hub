import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { type AgentPrincipal, RANK, resolveActor } from "../access.js";
import { deny, runAudited } from "../audit.js";
import type { Db, Executor } from "../db/client.js";
import { agentTokens, publishUploadTickets, updateUploadTickets, users } from "../db/schema.js";
import { ForbiddenError, InvalidError, TooLargeError } from "../errors.js";
import { normalizeId } from "../ids.js";
import { normalizeCapabilities } from "./capabilities.js";
import { requireItem, requireTokenUnexpiredNow, tokenAsItStands } from "./common.js";
import {
  type FeatureFlagMap,
  getOrgFeatureOverrides,
  lockOrgFeatureFlagSharedTx,
  resolveFeatureFlags,
} from "./feature-flags.js";
import type { PublishInput } from "./items.js";

const TICKET_TTL_MS = 5 * 60_000;
const TOKEN_PATTERN = /^ahu\.[A-Za-z0-9_-]{43}$/;
const UPDATE_TOKEN_PATTERN = /^ahuu\.[A-Za-z0-9_-]{43}$/;

export type PublishUploadAuthMode = "dev" | "cloudflare-access" | "oidc";

export type PublishUploadIntent = Pick<
  PublishInput,
  "kind" | "title" | "message" | "dataClass" | "capabilities"
> & { fileSize: number; fileSha256: string; issuedAuthMode?: PublishUploadAuthMode };

export interface PublishUploadPolicy {
  /** Receiving Hub's organization ID (`ORG_NAME`). */
  expectedOrgId?: string;
  /** Receiving Hub's active authentication mode (`AUTH_MODE`). */
  expectedAuthMode?: PublishUploadAuthMode;
  /** Active canonical OIDC issuer in `AUTH_MODE=oidc`, or `null`/undefined outside OIDC mode. */
  expectedOidcIssuer?: string | null;
  /** When false (e.g. `AUTH_MODE=cloudflare-access`), refuse bearer-backed `sourceTokenId` tickets. */
  allowSourceToken?: boolean;
  /** When set, enforces that the organization's live `agent_tokens` flag is enabled for bearer-backed tickets. */
  requireAgentTokensEnabled?: { defaults: FeatureFlagMap };
  /** Organization email domain policy matching `ALLOWED_EMAIL_DOMAINS`. */
  isEmailAllowed?: (email: string) => boolean;
}

export interface UpdateUploadIntent {
  message?: string;
  baseVersionId?: string;
  /** Omitted means inherit the current version's capabilities; [] clears; list replaces. */
  capabilities?: string[];
  fileSize: number;
  fileSha256: string;
  maxHtmlBytes?: number;
  issuedAuthMode?: PublishUploadAuthMode;
}

export function isUpdateUploadToken(token: string): boolean {
  return UPDATE_TOKEN_PATTERN.test(token);
}

export class InvalidPublishUploadToken extends Error {
  constructor() {
    super("invalid or expired upload token");
    this.name = "InvalidPublishUploadToken";
  }
}

export async function preparePublishUpload(db: Db, principal: AgentPrincipal, intent: PublishUploadIntent) {
  const actor = await resolveActor(db, principal);
  if (!actor.userId || !actor.agentId || !actor.scopes?.includes("publish")) {
    throw new ForbiddenError("upload tokens require a delegated agent with publish scope");
  }
  const { agentId, userId } = actor;
  const token = `ahu.${randomBytes(32).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + TICKET_TTL_MS);
  await db.transaction(async (tx) => {
    await tx.delete(publishUploadTickets).where(lt(publishUploadTickets.expiresAt, sql`now()`));
    await tx.insert(publishUploadTickets).values({
      tokenHash: hash(token),
      orgId: actor.orgId,
      agentId,
      userId,
      sourceTokenId: actor.tokenId,
      issuedAuthMode: intent.issuedAuthMode ?? null,
      kind: intent.kind,
      title: intent.title,
      message: intent.message ?? null,
      dataClass: intent.dataClass ?? "working",
      capabilities: intent.capabilities ?? null,
      fileSize: intent.fileSize,
      fileSha256: intent.fileSha256,
      expiresAt,
    });
  });
  return { token, expiresAt };
}

export async function prepareUpdateUpload(
  db: Db,
  principal: AgentPrincipal,
  itemId: string,
  intent: UpdateUploadIntent,
) {
  const canonicalItemId = normalizeId(itemId.trim(), "item") ?? itemId.trim();
  let baseVersionId: string | null = null;
  if (intent.baseVersionId !== undefined) {
    const normalized = normalizeId(intent.baseVersionId.trim(), "version");
    if (!normalized) {
      throw new InvalidError("baseVersionId must be a valid version ID");
    }
    baseVersionId = normalized;
  }
  const normalizedCapabilities =
    intent.capabilities !== undefined ? normalizeCapabilities(intent.capabilities) : null;
  const actor = await resolveActor(db, principal);
  const token = `ahuu.${randomBytes(32).toString("base64url")}`;
  const minted = await runAudited(db, async (tx) => {
    // Re-read the live token row (FOR SHARE), then lock and verify item access at editor rank
    // before checking service-agent/token scopes so revoked/expired tokens and inaccessible items
    // always answer not_found (matching inline update; zero existence leak).
    const liveActor = await tokenAsItStands(tx, actor, "version.create", canonicalItemId, {
      lock: true,
    });
    const loaded = await requireItem(tx, liveActor, "version.create", canonicalItemId, RANK.editor, {
      lock: true,
      recheckTokenExpiry: true,
    });
    if (!liveActor.userId || !liveActor.agentId || !liveActor.scopes?.includes("publish")) {
      throw deny(
        liveActor,
        "version.create",
        new ForbiddenError("upload tokens require a delegated agent with publish scope"),
        !liveActor.userId ? "service_agent_has_no_author" : "token_scope",
        { itemId: canonicalItemId },
      );
    }
    const { agentId, userId } = liveActor;
    if (
      loaded.item.kind === "html" &&
      intent.maxHtmlBytes !== undefined &&
      intent.fileSize > intent.maxHtmlBytes
    ) {
      throw new TooLargeError(intent.fileSize, intent.maxHtmlBytes);
    }
    if (normalizedCapabilities && normalizedCapabilities.length > 0) {
      if (loaded.item.kind !== "html") {
        throw new InvalidError("only html declares capabilities");
      }
      if (loaded.item.dataClass === "customer") {
        throw new InvalidError("customer items are static-only and cannot declare bridge capabilities");
      }
    }
    // Compute expiry at insertion (after lock waits) so wait time never consumes the ticket TTL.
    const [inserted] = await tx
      .insert(updateUploadTickets)
      .values({
        tokenHash: hash(token),
        orgId: liveActor.orgId,
        agentId,
        userId,
        sourceTokenId: liveActor.tokenId,
        issuedAuthMode: intent.issuedAuthMode ?? null,
        itemId: loaded.item.id,
        kind: loaded.item.kind,
        message: intent.message ?? null,
        baseVersionId,
        capabilities: normalizedCapabilities,
        fileSize: intent.fileSize,
        fileSha256: intent.fileSha256,
        expiresAt: sql`clock_timestamp() + (${TICKET_TTL_MS} * interval '1 millisecond')`,
      })
      .returning({ expiresAt: updateUploadTickets.expiresAt });
    // Final-statement expiry recheck: roll back the ticket if the token expired during writes.
    await requireTokenUnexpiredNow(tx, liveActor, "version.create", canonicalItemId);
    if (!inserted) throw new Error("failed to insert update upload ticket");
    return { kind: loaded.item.kind, expiresAt: inserted.expiresAt };
  });
  // Clean up expired tickets outside the item lock and without waiting on locked rows.
  // Use statement_timestamp() (stable within the statement) so PostgreSQL uses the expiry index.
  await db
    .execute(sql`
      DELETE FROM update_upload_tickets
      WHERE token_hash IN (
        SELECT token_hash FROM update_upload_tickets
        WHERE expires_at < statement_timestamp()
        FOR UPDATE SKIP LOCKED
      )
    `)
    .catch(() => {});
  return { token, expiresAt: minted.expiresAt, kind: minted.kind };
}

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function activeSourceTokenSql(
  sourceTokenIdCol: typeof publishUploadTickets.sourceTokenId | typeof updateUploadTickets.sourceTokenId,
  agentIdCol: typeof publishUploadTickets.agentId | typeof updateUploadTickets.agentId,
) {
  return or(
    isNull(sourceTokenIdCol),
    sql`EXISTS (
      SELECT 1 FROM ${agentTokens}
      WHERE ${agentTokens.id} = ${sourceTokenIdCol}
        AND ${agentTokens.agentId} = ${agentIdCol}
        AND ${agentTokens.revokedAt} IS NULL
        AND (${agentTokens.expiresAt} IS NULL OR ${agentTokens.expiresAt} > clock_timestamp())
        AND 'publish' = ANY(${agentTokens.scopes})
    )`,
  );
}

async function verifyTicketPolicy(
  db: Executor,
  ticket: {
    orgId: string;
    userId: string;
    agentId: string;
    sourceTokenId: string | null;
    issuedAuthMode: string | null;
  },
  lock: boolean,
  policy?: PublishUploadPolicy,
) {
  if (policy?.expectedOrgId && ticket.orgId !== policy.expectedOrgId) {
    throw new InvalidPublishUploadToken();
  }
  if (policy?.expectedAuthMode && ticket.issuedAuthMode !== policy.expectedAuthMode) {
    throw new InvalidPublishUploadToken();
  }
  if (policy?.allowSourceToken === false && ticket.sourceTokenId !== null) {
    throw new InvalidPublishUploadToken();
  }
  if (ticket.sourceTokenId !== null && policy?.requireAgentTokensEnabled) {
    if (lock) {
      await lockOrgFeatureFlagSharedTx(db, ticket.orgId, "agent_tokens");
    }
    const overrides = await getOrgFeatureOverrides(db, ticket.orgId);
    if (!resolveFeatureFlags(policy.requireAgentTokensEnabled.defaults, overrides).agent_tokens) {
      throw new InvalidPublishUploadToken();
    }
  }
  const requiredIssuer =
    typeof policy?.expectedOidcIssuer === "string" && policy.expectedOidcIssuer.length > 0
      ? policy.expectedOidcIssuer
      : null;
  // Lock order: `users` (FOR SHARE) before `agent_tokens` (FOR SHARE), matching `revokeUserCredentialsTx`.
  const userQuery = db
    .select({
      email: users.email,
      oidcIssuer: users.oidcIssuer,
      oidcSub: users.oidcSub,
      signedInAt: users.signedInAt,
    })
    .from(users)
    .where(and(eq(users.orgId, ticket.orgId), eq(users.id, ticket.userId)));
  const [user] = await (lock ? userQuery.for("share") : userQuery);
  if (!user) throw new InvalidPublishUploadToken();
  if (requiredIssuer !== null) {
    if (!ticket.sourceTokenId) throw new InvalidPublishUploadToken();
    if (user.oidcIssuer !== requiredIssuer || user.oidcSub === null || user.signedInAt === null) {
      throw new InvalidPublishUploadToken();
    }
  } else if (user.oidcIssuer !== null && user.signedInAt === null) {
    throw new InvalidPublishUploadToken();
  }
  if (policy?.isEmailAllowed && !policy.isEmailAllowed(user.email)) {
    throw new InvalidPublishUploadToken();
  }
  if (ticket.sourceTokenId) {
    const active = db
      .select({ id: agentTokens.id, issuedOidcIssuer: agentTokens.issuedOidcIssuer })
      .from(agentTokens)
      .where(
        and(
          eq(agentTokens.id, ticket.sourceTokenId),
          eq(agentTokens.agentId, ticket.agentId),
          isNull(agentTokens.revokedAt),
          or(isNull(agentTokens.expiresAt), gt(agentTokens.expiresAt, sql`clock_timestamp()`)),
          sql`'publish' = ANY(${agentTokens.scopes})`,
        ),
      );
    const [source] = await (lock ? active.for("share") : active);
    if (!source) throw new InvalidPublishUploadToken();
    if (requiredIssuer !== null && source.issuedOidcIssuer !== requiredIssuer) {
      throw new InvalidPublishUploadToken();
    }
  }
}

export function readPublishUpload(db: Db, token: string, policy?: PublishUploadPolicy) {
  if (!TOKEN_PATTERN.test(token)) throw new InvalidPublishUploadToken();
  return requirePublishUpload(db, hash(token), false, policy);
}

export function readUpdateUpload(db: Db, token: string, policy?: PublishUploadPolicy) {
  if (!UPDATE_TOKEN_PATTERN.test(token)) throw new InvalidPublishUploadToken();
  return requireUpdateUpload(db, hash(token), false, policy);
}

/** Recheck during publish. The final transaction locks the ticket through recording its receipt. */
export async function requirePublishUpload(
  db: Executor,
  tokenHash: string,
  lock = false,
  policy?: PublishUploadPolicy,
) {
  if (!lock) {
    const [ticket] = await db
      .select()
      .from(publishUploadTickets)
      .where(
        and(
          eq(publishUploadTickets.tokenHash, tokenHash),
          gt(publishUploadTickets.expiresAt, sql`clock_timestamp()`),
          activeSourceTokenSql(publishUploadTickets.sourceTokenId, publishUploadTickets.agentId),
        ),
      );
    if (!ticket) throw new InvalidPublishUploadToken();
    await verifyTicketPolicy(db, ticket, false, policy);
    return ticket;
  }
  const [ticket] = await db
    .select()
    .from(publishUploadTickets)
    .where(
      and(
        eq(publishUploadTickets.tokenHash, tokenHash),
        gt(publishUploadTickets.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .for("update");
  if (!ticket) throw new InvalidPublishUploadToken();
  await verifyTicketPolicy(db, ticket, true, policy);
  // Post-lock clock recheck: PostgreSQL evaluates WHERE before waiting on FOR UPDATE /
  // FOR SHARE, so re-verify both ticket and source-token expiry together in one SQL statement
  // now that both locks are held.
  const [fresh] = await db
    .select({ ok: sql<number>`1` })
    .from(publishUploadTickets)
    .where(
      and(
        eq(publishUploadTickets.tokenHash, tokenHash),
        gt(publishUploadTickets.expiresAt, sql`clock_timestamp()`),
        activeSourceTokenSql(publishUploadTickets.sourceTokenId, publishUploadTickets.agentId),
      ),
    );
  if (!fresh) throw new InvalidPublishUploadToken();
  return ticket;
}

/** Recheck during update. The final transaction locks the ticket through recording its receipt. */
export async function requireUpdateUpload(
  db: Executor,
  tokenHash: string,
  lock = false,
  policy?: PublishUploadPolicy,
) {
  if (!lock) {
    const [ticket] = await db
      .select()
      .from(updateUploadTickets)
      .where(
        and(
          eq(updateUploadTickets.tokenHash, tokenHash),
          gt(updateUploadTickets.expiresAt, sql`clock_timestamp()`),
          activeSourceTokenSql(updateUploadTickets.sourceTokenId, updateUploadTickets.agentId),
        ),
      );
    if (!ticket) throw new InvalidPublishUploadToken();
    await verifyTicketPolicy(db, ticket, false, policy);
    return ticket;
  }
  const [ticket] = await db
    .select()
    .from(updateUploadTickets)
    .where(
      and(
        eq(updateUploadTickets.tokenHash, tokenHash),
        gt(updateUploadTickets.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .for("update");
  if (!ticket) throw new InvalidPublishUploadToken();
  await verifyTicketPolicy(db, ticket, true, policy);
  // Post-lock clock recheck: PostgreSQL evaluates WHERE before waiting on FOR UPDATE /
  // FOR SHARE, so re-verify both ticket and source-token expiry together in one SQL statement
  // now that both locks are held.
  const [fresh] = await db
    .select({ ok: sql<number>`1` })
    .from(updateUploadTickets)
    .where(
      and(
        eq(updateUploadTickets.tokenHash, tokenHash),
        gt(updateUploadTickets.expiresAt, sql`clock_timestamp()`),
        activeSourceTokenSql(updateUploadTickets.sourceTokenId, updateUploadTickets.agentId),
      ),
    );
  if (!fresh) throw new InvalidPublishUploadToken();
  return ticket;
}

export async function recordPublishUpload(
  tx: Executor,
  tokenHash: string,
  itemId: string,
  versionId: string,
) {
  await tx
    .update(publishUploadTickets)
    .set({ itemId, versionId })
    .where(eq(publishUploadTickets.tokenHash, tokenHash));
}

/**
 * Final live-clock expiry recheck at the end of a ticket-backed publish commit transaction (after
 * storage-key locks and item/grant writes) so neither the upload ticket nor its source bearer
 * token can commit after expiring while waiting on blocking locks.
 */
export async function assertPublishUploadUnexpiredTx(tx: Executor, tokenHash: string): Promise<void> {
  const [ticket] = await tx
    .select({
      sourceTokenId: publishUploadTickets.sourceTokenId,
      agentId: publishUploadTickets.agentId,
    })
    .from(publishUploadTickets)
    .where(
      and(
        eq(publishUploadTickets.tokenHash, tokenHash),
        gt(publishUploadTickets.expiresAt, sql`clock_timestamp()`),
      ),
    );
  if (!ticket) throw new InvalidPublishUploadToken();
  if (ticket.sourceTokenId) {
    const [source] = await tx
      .select({ id: agentTokens.id })
      .from(agentTokens)
      .where(
        and(
          eq(agentTokens.id, ticket.sourceTokenId),
          eq(agentTokens.agentId, ticket.agentId),
          isNull(agentTokens.revokedAt),
          or(isNull(agentTokens.expiresAt), gt(agentTokens.expiresAt, sql`clock_timestamp()`)),
          sql`'publish' = ANY(${agentTokens.scopes})`,
        ),
      );
    if (!source) throw new InvalidPublishUploadToken();
  }
}

export async function recordUpdateUpload(tx: Executor, tokenHash: string, versionId: string) {
  const [updated] = await tx
    .update(updateUploadTickets)
    .set({ versionId })
    .where(
      and(
        eq(updateUploadTickets.tokenHash, tokenHash),
        isNull(updateUploadTickets.versionId),
        gt(updateUploadTickets.expiresAt, sql`clock_timestamp()`),
        activeSourceTokenSql(updateUploadTickets.sourceTokenId, updateUploadTickets.agentId),
      ),
    )
    .returning({ tokenHash: updateUploadTickets.tokenHash });
  if (!updated) {
    throw new InvalidPublishUploadToken();
  }
}
