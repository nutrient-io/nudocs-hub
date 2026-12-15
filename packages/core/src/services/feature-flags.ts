// Per-organisation runtime feature-flag overrides.
// Allows internal dogfooding and open-source / commercial editions to run the same codebase
// while independently enabling or disabling capabilities via env defaults or DB overrides.

import { and, eq, sql } from "drizzle-orm";
import { type Principal, resolveActor } from "../access.js";
import { actorFields, deny, runAudited, writeAudit } from "../audit.js";
import type { Db, Executor } from "../db/client.js";
import { orgFeatureFlags } from "../db/schema.js";
import { ForbiddenError, InvalidError } from "../errors.js";
import { type AdminActorVerification, lockOidcOrgTx, verifyAdminActorTx } from "./identity.js";

export const FEATURE_FLAG_KEYS = [
  "dws_upgrade_cta",
  "guest_links",
  "connectors",
  "ai_bridge",
  "self_host_onboarding",
  "agent_tokens",
] as const;

export type FeatureFlagKey = (typeof FEATURE_FLAG_KEYS)[number];

export type FeatureFlagMap = Record<FeatureFlagKey, boolean>;
export type FeatureFlagOverrides = Partial<FeatureFlagMap>;

export function isFeatureFlagKey(value: string): value is FeatureFlagKey {
  return (FEATURE_FLAG_KEYS as readonly string[]).includes(value);
}

/**
 * Acquires the canonical per-organization, per-flag exclusive advisory transaction lock for flag
 * toggles (`setOrgFeatureFlag`) so writers serialize cleanly against concurrent readers even when
 * no explicit row exists yet in `org_feature_flags`.
 */
export async function lockOrgFeatureFlagTx(tx: Executor, orgId: string, key: FeatureFlagKey): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`org-feature-flag:${orgId}:${key}`}::text, 0))`,
  );
}

/**
 * Acquires the shared reader half of the per-organization, per-flag advisory lock so concurrent
 * flag-gated reads/mutations (token issuance, prepared upload commits, delegated bearer checks)
 * do not block one another while still serializing cleanly against `setOrgFeatureFlag`.
 */
export async function lockOrgFeatureFlagSharedTx(
  tx: Executor,
  orgId: string,
  key: FeatureFlagKey,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`org-feature-flag:${orgId}:${key}`}::text, 0))`,
  );
}

/** Reads explicit DB overrides for one organisation. Unset flags fall back to env defaults. */
export async function getOrgFeatureOverrides(db: Executor, orgId: string): Promise<FeatureFlagOverrides> {
  const rows = await db
    .select({ flagKey: orgFeatureFlags.flagKey, enabled: orgFeatureFlags.enabled })
    .from(orgFeatureFlags)
    .where(eq(orgFeatureFlags.orgId, orgId));
  const out: FeatureFlagOverrides = {};
  for (const row of rows) {
    if (isFeatureFlagKey(row.flagKey)) out[row.flagKey] = row.enabled;
  }
  return out;
}

/** Merges env defaults with per-org DB overrides. */
export function resolveFeatureFlags(
  defaults: FeatureFlagMap,
  overrides: FeatureFlagOverrides,
): FeatureFlagMap {
  return {
    dws_upgrade_cta: overrides.dws_upgrade_cta ?? defaults.dws_upgrade_cta,
    guest_links: overrides.guest_links ?? defaults.guest_links,
    connectors: overrides.connectors ?? defaults.connectors,
    ai_bridge: overrides.ai_bridge ?? defaults.ai_bridge,
    self_host_onboarding: overrides.self_host_onboarding ?? defaults.self_host_onboarding,
    agent_tokens: overrides.agent_tokens ?? defaults.agent_tokens,
  };
}

/**
 * Sets or clears (when `enabled === null`) one org-level feature flag override.
 * Human-in-person organization administrator only (C7 + org-policy RBAC):
 * agent tokens and non-admin members are always refused.
 */
export async function setOrgFeatureFlag(
  db: Db,
  principal: Principal,
  key: string,
  enabled: boolean | null,
  opts?: { isAdmin?: boolean; actorVerification?: AdminActorVerification },
): Promise<FeatureFlagOverrides> {
  if (principal.kind !== "user") {
    throw new ForbiddenError("only a person signed in to the web app can change feature flags");
  }
  if (!opts?.isAdmin && !opts?.actorVerification) {
    throw new ForbiddenError("only an organization administrator can change feature flags");
  }
  if (!isFeatureFlagKey(key)) {
    throw new InvalidError(`unknown feature flag: ${key}`);
  }
  if (enabled !== null && typeof enabled !== "boolean") {
    throw new InvalidError("enabled must be a boolean or null");
  }
  const actor = await resolveActor(db, principal);

  return runAudited(db, async (tx) => {
    // Canonical lock order: oidc-signin:<org> -> org-feature-flag:<org>:<key> -> users FOR SHARE.
    if (opts?.actorVerification) {
      await lockOidcOrgTx(tx, actor.orgId);
    }
    await lockOrgFeatureFlagTx(tx, actor.orgId, key);
    if (opts?.actorVerification) {
      const verified = await verifyAdminActorTx(tx, actor, opts.actorVerification, {
        alreadyLockedOidcOrg: true,
      });
      if (!verified.ok) {
        throw deny(actor, "org.features.update", new ForbiddenError(verified.message), verified.reason, {
          detail: { flag: key },
        });
      }
    }

    if (enabled === null) {
      await tx
        .delete(orgFeatureFlags)
        .where(and(eq(orgFeatureFlags.orgId, actor.orgId), eq(orgFeatureFlags.flagKey, key)));
    } else {
      await tx
        .insert(orgFeatureFlags)
        .values({
          orgId: actor.orgId,
          flagKey: key,
          enabled,
          updatedByUserId: actor.userId as string,
        })
        .onConflictDoUpdate({
          target: [orgFeatureFlags.orgId, orgFeatureFlags.flagKey],
          set: {
            enabled,
            updatedByUserId: actor.userId as string,
            updatedAt: sql`now()`,
          },
        });
    }
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "org.features.update",
      outcome: "allowed",
      detail: { flag: key, enabled },
    });
    return getOrgFeatureOverrides(tx, actor.orgId);
  });
}
