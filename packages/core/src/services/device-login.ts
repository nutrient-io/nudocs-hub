// CLI device-code login.
//
// Lets a person authenticate `hub login --device` in a browser (including behind Cloudflare
// Access SSO) without manually creating and copy-pasting an agent token.
//
// Security invariants:
// - The raw `device_code` is 256 bits of CSPRNG entropy; only its SHA-256 hex digest is stored.
// - No raw agent token is ever stored in Postgres: the delegated agent token is minted once
//   atomically inside `pollDeviceCode` when `status` transitions `approved` -> `consumed`.
// - Only a signed-in human (`UserPrincipal`) may look up or approve/deny a code; agent tokens
//   are refused with ForbiddenError.
// - Codes expire after `DEVICE_CODE_TTL_SECONDS` (10 minutes) and cannot be reused.

import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import { resolveActor, SCOPES, type Scope, type UserPrincipal } from "../access.js";
import { actorFields, writeAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import { agents, agentTokens, cliDeviceCodes, users } from "../db/schema.js";
import { ForbiddenError, InvalidError, NotFoundError } from "../errors.js";
import { newId } from "../ids.js";
import {
  type FeatureFlagMap,
  getOrgFeatureOverrides,
  lockOrgFeatureFlagSharedTx,
  resolveFeatureFlags,
} from "./feature-flags.js";

/** Default lifetime of a pending device login code (10 minutes). */
export const DEVICE_CODE_TTL_SECONDS = 600;
/** Recommended CLI polling interval in seconds. */
export const DEVICE_CODE_POLL_INTERVAL_SECONDS = 2;
/** Default lifetime of a delegated agent token minted via device login (90 days). */
export const DEVICE_TOKEN_TTL_DAYS = 90;
/** Default scopes requested when the CLI does not specify `--scopes`. */
export const DEFAULT_DEVICE_SCOPES: readonly Scope[] = ["read", "comment", "publish"];

// Unambiguous uppercase alphanumeric characters (excludes 0, O, 1, I, L).
const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const USER_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

function generateUserCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += USER_CODE_ALPHABET[(bytes[i] as number) & 31];
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** Normalizes user input (`abcd1234`, `ABCD-1234`, ` abcd 1234 `) to `XXXX-XXXX`, or null. */
export function normalizeUserCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\s-]+/g, "").toUpperCase();
  if (!USER_CODE_RE.test(cleaned)) return null;
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

function validateDeviceScopes(raw: unknown): Scope[] {
  if (raw === undefined || raw === null) return [...DEFAULT_DEVICE_SCOPES];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new InvalidError("scopes must be a non-empty list");
  }
  const unique: Scope[] = [];
  for (const s of raw) {
    if (typeof s !== "string" || !(SCOPES as readonly string[]).includes(s)) {
      throw new InvalidError(`unknown scope ${String(s)}`);
    }
    if (!unique.includes(s as Scope)) unique.push(s as Scope);
  }
  return unique;
}

function validateDeviceName(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return "cli";
  if (typeof raw !== "string") throw new InvalidError("name must be a string");
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 80) {
    throw new InvalidError("name must be 1 to 80 characters");
  }
  return trimmed;
}

export interface StartedDeviceLogin {
  id: string;
  deviceCode: string;
  userCode: string;
  name: string;
  scopes: Scope[];
  expiresInSeconds: number;
  intervalSeconds: number;
}

/** Starts a new pending CLI device-code login session (public, called by `hub login --device`). */
export async function startDeviceLogin(
  db: Db,
  input: {
    orgId: string;
    name?: string | null;
    scopes?: readonly string[] | null;
    ttlSeconds?: number;
  },
): Promise<StartedDeviceLogin> {
  const name = validateDeviceName(input.name);
  const scopes = validateDeviceScopes(input.scopes);
  const ttlSeconds = input.ttlSeconds ?? DEVICE_CODE_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 10 || ttlSeconds > 3600) {
    throw new InvalidError("ttlSeconds must be between 10 and 3600");
  }

  // Opportunistically prune rows expired more than 24 hours ago.
  await db
    .delete(cliDeviceCodes)
    .where(lt(cliDeviceCodes.expiresAt, sql`now() - interval '24 hours'`))
    .catch(() => {});

  const id = newId("deviceCode");
  const deviceCode = randomBytes(32).toString("base64url");
  const deviceCodeHash = sha256Hex(deviceCode);
  const userCode = generateUserCode();

  await db.insert(cliDeviceCodes).values({
    id,
    orgId: input.orgId,
    deviceCodeHash,
    userCode,
    tokenName: name,
    scopes,
    status: "pending",
    expiresAt: sql`now() + make_interval(secs => ${ttlSeconds})`,
  });

  return {
    id,
    deviceCode,
    userCode,
    name,
    scopes,
    expiresInSeconds: ttlSeconds,
    intervalSeconds: DEVICE_CODE_POLL_INTERVAL_SECONDS,
  };
}

export interface DeviceCodeView {
  id: string;
  userCode: string;
  name: string;
  scopes: Scope[];
  status: "pending" | "approved" | "denied" | "consumed" | "expired";
  expiresAt: Date;
}

/** Reads a device login request by its short user code for the browser approval UI (human only). */
export async function lookupDeviceCodeForUser(
  db: Db,
  user: UserPrincipal,
  rawUserCode: unknown,
): Promise<DeviceCodeView> {
  if ((user as { kind: string }).kind !== "user") {
    throw new ForbiddenError("only a person can inspect a device login code");
  }
  const actor = await resolveActor(db, user);
  const userCode = normalizeUserCode(rawUserCode);
  if (!userCode) throw new NotFoundError("device code");

  const [row] = await db
    .select({
      id: cliDeviceCodes.id,
      userCode: cliDeviceCodes.userCode,
      tokenName: cliDeviceCodes.tokenName,
      scopes: cliDeviceCodes.scopes,
      status: cliDeviceCodes.status,
      expiresAt: cliDeviceCodes.expiresAt,
      expired: sql<boolean>`${cliDeviceCodes.expiresAt} <= clock_timestamp()`,
    })
    .from(cliDeviceCodes)
    .where(and(eq(cliDeviceCodes.orgId, actor.orgId), eq(cliDeviceCodes.userCode, userCode)));

  if (!row) throw new NotFoundError("device code");
  const effectiveStatus =
    row.status === "pending" && row.expired ? "expired" : (row.status as DeviceCodeView["status"]);
  return {
    id: row.id,
    userCode: row.userCode,
    name: row.tokenName,
    scopes: row.scopes as Scope[],
    status: effectiveStatus,
    expiresAt: row.expiresAt,
  };
}

/** Approves or denies a pending device login request as the signed-in person (human only). */
export async function resolveDeviceCode(
  db: Db,
  user: UserPrincipal,
  rawUserCode: unknown,
  decision: "approve" | "deny",
  opts?: {
    isAdmin?: boolean;
    expectedSessionGen?: number;
    expectedOidcIssuer?: string | null;
    isEmailAllowed?: (email: string) => boolean;
  },
): Promise<DeviceCodeView> {
  if ((user as { kind: string }).kind !== "user") {
    throw new ForbiddenError("only a person can approve or deny a device login");
  }
  if (decision !== "approve" && decision !== "deny") {
    throw new InvalidError("decision must be approve or deny");
  }
  const actor = await resolveActor(db, user);
  const userCode = normalizeUserCode(rawUserCode);
  if (!userCode) throw new NotFoundError("device code");

  return db.transaction(async (tx) => {
    // Canonical lock order: lock `users` (FOR SHARE) BEFORE `cli_device_codes` (FOR UPDATE) to
    // match `revokeUserCredentialsTx` and prevent 40P01 deadlocks, while validating that the
    // approving session generation has not been revoked in flight.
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
      typeof opts?.expectedOidcIssuer === "string" && opts.expectedOidcIssuer.length > 0
        ? opts.expectedOidcIssuer
        : null;
    if (
      !person ||
      (person.oidcIssuer !== null && person.signedInAt === null) ||
      (requiredIssuer !== null &&
        (person.oidcIssuer !== requiredIssuer || person.oidcSub === null || person.signedInAt === null)) ||
      (opts?.expectedSessionGen !== undefined && person.sessionGeneration !== opts.expectedSessionGen) ||
      (opts?.isEmailAllowed !== undefined && !opts.isEmailAllowed(person.email))
    ) {
      throw new ForbiddenError("your sign-in session is no longer valid; sign in again");
    }
    const stampedIssuer =
      opts?.expectedOidcIssuer !== undefined
        ? requiredIssuer
        : person.oidcIssuer !== null && person.oidcSub !== null && person.signedInAt !== null
          ? person.oidcIssuer
          : null;

    const [row] = await tx
      .select({
        id: cliDeviceCodes.id,
        userCode: cliDeviceCodes.userCode,
        tokenName: cliDeviceCodes.tokenName,
        scopes: cliDeviceCodes.scopes,
        status: cliDeviceCodes.status,
        expiresAt: cliDeviceCodes.expiresAt,
        expired: sql<boolean>`${cliDeviceCodes.expiresAt} <= clock_timestamp()`,
      })
      .from(cliDeviceCodes)
      .where(and(eq(cliDeviceCodes.orgId, actor.orgId), eq(cliDeviceCodes.userCode, userCode)))
      .for("update");

    if (!row) throw new NotFoundError("device code");
    if (row.expired && row.status === "pending") {
      throw new InvalidError("this login code has expired; run hub login --device again");
    }
    if (row.status !== "pending") {
      throw new InvalidError("this login code has already been used");
    }
    if (decision === "approve" && (row.scopes as Scope[]).includes("audit") && opts?.isAdmin !== true) {
      throw new ForbiddenError("only an organization admin can approve a device token with audit scope");
    }

    const nextStatus = decision === "approve" ? "approved" : "denied";
    const [resolvedRow] = await tx
      .update(cliDeviceCodes)
      .set({
        status: nextStatus,
        approvedByUserId: decision === "approve" ? actor.userId : null,
        approvedOidcIssuer: decision === "approve" ? stampedIssuer : null,
        resolvedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(cliDeviceCodes.id, row.id),
          eq(cliDeviceCodes.status, "pending"),
          gt(cliDeviceCodes.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .returning({ id: cliDeviceCodes.id });
    if (!resolvedRow) {
      throw new InvalidError("this login code has expired; run hub login --device again");
    }

    await writeAudit(tx, {
      ...actorFields(actor),
      action: decision === "approve" ? "device_login.approve" : "device_login.deny",
      outcome: "allowed",
      detail: {
        deviceCodeId: row.id,
        scopes: row.scopes,
      },
    });

    return {
      id: row.id,
      userCode: row.userCode,
      name: row.tokenName,
      scopes: row.scopes as Scope[],
      status: nextStatus,
      expiresAt: row.expiresAt,
    };
  });
}

export type PollDeviceCodeResult =
  | { status: "pending"; intervalSeconds: number }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "invalid" }
  | { status: "disabled" }
  | {
      status: "approved";
      rawToken: string;
      tokenId: string;
      agentId: string;
      name: string;
      scopes: Scope[];
      actsFor: { email: string; name: string };
    };

/**
 * Polls a device code from the CLI. When approved, atomically marks the code `consumed` and
 * mints a fresh delegated agent token for the approving person in the same transaction.
 */
export async function pollDeviceCode(
  db: Db,
  input: {
    orgId: string;
    deviceCode: string;
    expectedOidcIssuer?: string | null;
    isEmailAllowed?: (email: string) => boolean;
    /** Re-verifies current organization admin status under the user row lock when minting `audit` scope. */
    isAdminAllowed?: (email: string) => boolean;
    requireAgentTokensEnabled?: { defaults: FeatureFlagMap };
  },
): Promise<PollDeviceCodeResult> {
  if (typeof input.deviceCode !== "string" || input.deviceCode.length < 16 || input.deviceCode.length > 256) {
    return { status: "invalid" };
  }
  const hash = sha256Hex(input.deviceCode);

  return db.transaction(async (tx) => {
    // Read without locking first to discover code state and `approvedByUserId`, so pending/unknown
    // polls never block on unrelated exclusive feature-flag or user-row locks (Loop 35 P2 #4).
    const [peek] = await tx
      .select({
        id: cliDeviceCodes.id,
        status: cliDeviceCodes.status,
        approvedByUserId: cliDeviceCodes.approvedByUserId,
        expired: sql<boolean>`${cliDeviceCodes.expiresAt} <= clock_timestamp()`,
      })
      .from(cliDeviceCodes)
      .where(and(eq(cliDeviceCodes.orgId, input.orgId), eq(cliDeviceCodes.deviceCodeHash, hash)));

    if (!peek || peek.status === "consumed") return { status: "invalid" };
    if (peek.status === "denied") return { status: "denied" };
    if (peek.expired) return { status: "expired" };
    if (peek.status === "pending") {
      if (input.requireAgentTokensEnabled) {
        const overrides = await getOrgFeatureOverrides(tx, input.orgId);
        if (!resolveFeatureFlags(input.requireAgentTokensEnabled.defaults, overrides).agent_tokens) {
          return { status: "disabled" };
        }
      }
      return { status: "pending", intervalSeconds: DEVICE_CODE_POLL_INTERVAL_SECONDS };
    }
    if (peek.status !== "approved" || !peek.approvedByUserId) return { status: "invalid" };

    // Only once the code is eligible to mint do we acquire locks in canonical order:
    // `org-feature-flag:<org>:agent_tokens` -> `users` (FOR SHARE) -> `cli_device_codes` (FOR UPDATE).
    if (input.requireAgentTokensEnabled) {
      await lockOrgFeatureFlagSharedTx(tx, input.orgId, "agent_tokens");
      const overrides = await getOrgFeatureOverrides(tx, input.orgId);
      if (!resolveFeatureFlags(input.requireAgentTokensEnabled.defaults, overrides).agent_tokens) {
        return { status: "disabled" };
      }
    }

    const [person] = await tx
      .select({
        id: users.id,
        email: users.email,
        displayName: users.displayName,
        oidcIssuer: users.oidcIssuer,
        oidcSub: users.oidcSub,
        signedInAt: users.signedInAt,
      })
      .from(users)
      .where(and(eq(users.orgId, input.orgId), eq(users.id, peek.approvedByUserId)))
      .for("share");
    if (!person) return { status: "invalid" };

    const [row] = await tx
      .select({
        id: cliDeviceCodes.id,
        orgId: cliDeviceCodes.orgId,
        tokenName: cliDeviceCodes.tokenName,
        scopes: cliDeviceCodes.scopes,
        status: cliDeviceCodes.status,
        approvedByUserId: cliDeviceCodes.approvedByUserId,
        approvedOidcIssuer: cliDeviceCodes.approvedOidcIssuer,
        expired: sql<boolean>`${cliDeviceCodes.expiresAt} <= clock_timestamp()`,
      })
      .from(cliDeviceCodes)
      .where(and(eq(cliDeviceCodes.orgId, input.orgId), eq(cliDeviceCodes.id, peek.id)))
      .for("update");

    if (!row || row.status === "consumed") return { status: "invalid" };
    if (row.status === "denied") return { status: "denied" };
    if (row.expired) return { status: "expired" };
    if (row.status === "pending") {
      return { status: "pending", intervalSeconds: DEVICE_CODE_POLL_INTERVAL_SECONDS };
    }
    if (row.status !== "approved" || row.approvedByUserId !== person.id) return { status: "invalid" };

    const requiredIssuer =
      typeof input.expectedOidcIssuer === "string" && input.expectedOidcIssuer.length > 0
        ? input.expectedOidcIssuer
        : null;
    if (
      (person.oidcIssuer !== null && person.signedInAt === null) ||
      (requiredIssuer !== null &&
        (row.approvedOidcIssuer !== requiredIssuer ||
          person.oidcIssuer !== requiredIssuer ||
          person.oidcSub === null ||
          person.signedInAt === null)) ||
      (input.isEmailAllowed !== undefined && !input.isEmailAllowed(person.email)) ||
      ((row.scopes as Scope[]).includes("audit") &&
        input.isAdminAllowed !== undefined &&
        !input.isAdminAllowed(person.email))
    ) {
      await tx
        .update(cliDeviceCodes)
        .set({ status: "denied", resolvedAt: sql`clock_timestamp()` })
        .where(eq(cliDeviceCodes.id, row.id));
      return { status: "denied" };
    }

    const [consumed] = await tx
      .update(cliDeviceCodes)
      .set({ status: "consumed", consumedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(cliDeviceCodes.id, row.id),
          eq(cliDeviceCodes.status, "approved"),
          gt(cliDeviceCodes.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .returning({ id: cliDeviceCodes.id });
    if (!consumed) return { status: "expired" };

    const agentId = newId("agent");
    const tokenId = newId("token");
    const rawToken = `aht.${tokenId}.${randomBytes(32).toString("base64url")}`;
    const scopes = row.scopes as Scope[];
    const expiresAt = new Date(Date.now() + DEVICE_TOKEN_TTL_DAYS * 86_400_000);

    await tx.insert(agents).values({
      id: agentId,
      orgId: row.orgId,
      kind: "delegated",
      userId: person.id,
      name: row.tokenName,
      createdByUserId: person.id,
    });
    await tx.insert(agentTokens).values({
      id: tokenId,
      orgId: row.orgId,
      agentId,
      name: row.tokenName,
      tokenHash: sha256Hex(rawToken),
      scopes,
      issuedOidcIssuer: row.approvedOidcIssuer,
      expiresAt,
    });
    await writeAudit(tx, {
      orgId: row.orgId,
      actorUserId: person.id,
      actorAgentId: null,
      action: "token.create",
      outcome: "allowed",
      detail: {
        tokenId,
        agentId,
        agentKind: "delegated",
        scopes,
        expiresAt: expiresAt.toISOString(),
        source: "device_login",
        deviceCodeId: row.id,
      },
    });

    return {
      status: "approved",
      rawToken,
      tokenId,
      agentId,
      name: row.tokenName,
      scopes,
      actsFor: { email: person.email, name: person.displayName },
    };
  });
}
