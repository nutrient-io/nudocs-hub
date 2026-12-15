// The owner's per-item opt-in to interactive rendering of an HTML artifact.
// Turning it on for a confidential item lets a scripted page run against that data, and a
// scripted page can send out anything it can read (docs/ARCHITECTURE.md "Hardening
// result"). That is a risk-acceptance decision, so only the owner in person may make it:
// no agent token can, whatever its scopes, including `share` acting for the owner.

import { eq } from "drizzle-orm";
import { type Principal, RANK, resolveActor } from "../access.js";
import { actorFields, deny, runAudited, writeAudit } from "../audit.js";
import { items } from "../db/schema.js";
import { ForbiddenError, InvalidError } from "../errors.js";
import { type CoreDeps, requireItem } from "./common.js";
import { type ShareActorVerification, verifyActorCredentialTx } from "./sharing.js";

export interface RenderModeChange {
  itemId: string;
  before: boolean;
  after: boolean;
  dataClass: "working" | "confidential" | "customer";
}

/**
 * Sets `items.html_interactive`. Checks, in order, each refusal audited as a denied
 * `item.render_mode`:
 *  1. the principal is an agent → Forbidden, reason `owner_in_person_only` (whatever the id,
 *     so an agent learns nothing about the item);
 *  2. no access → NotFound (`not_found` / `no_access`), as for every item route;
 *  3. not the owner → Forbidden, `not_owner`;
 *  4. the item is not html → InvalidError (not audited: a malformed request, like other
 *     validation errors);
 *  5. enabling on a `customer` item → InvalidError, reason `customer_static_only` (C10:
 *     customer items render static whatever the flag says). Turning it off is allowed.
 * An allowed change is audited with `{ before, after, dataClass }` in the same transaction,
 * also when the value does not change (the owner's decision is still recorded).
 */
export async function setHtmlInteractive(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  enabled: boolean,
  actorVerification?: ShareActorVerification,
): Promise<RenderModeChange> {
  if (typeof enabled !== "boolean") throw new InvalidError("enabled must be a boolean");
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    if (actorVerification) {
      await verifyActorCredentialTx(tx, actor, "item.render_mode", [], actorVerification);
    }
    if (actor.agentKind !== null) {
      throw deny(
        actor,
        "item.render_mode",
        new ForbiddenError("only the owner, signed in in person, can change how an artifact renders"),
        "owner_in_person_only",
        { itemId, detail: { requested: enabled } },
      );
    }
    const { item } = await requireItem(tx, actor, "item.render_mode", itemId, RANK.viewer, { lock: true });
    if (actor.userId !== item.ownerUserId) {
      throw deny(
        actor,
        "item.render_mode",
        new ForbiddenError("only the owner can change how an artifact renders"),
        "not_owner",
        { itemId, detail: { requested: enabled } },
      );
    }
    if (item.kind !== "html") throw new InvalidError("only html items have a render mode");
    if (enabled && item.dataClass === "customer") {
      throw deny(
        actor,
        "item.render_mode",
        new InvalidError("customer items always render in static mode"),
        "customer_static_only",
        { itemId, detail: { requested: enabled, dataClass: item.dataClass } },
      );
    }
    const before = item.htmlInteractive;
    await tx.update(items).set({ htmlInteractive: enabled }).where(eq(items.id, item.id));
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "item.render_mode",
      outcome: "allowed",
      itemId: item.id,
      versionId: item.currentVersionId,
      detail: { before, after: enabled, dataClass: item.dataClass },
    });
    return { itemId: item.id, before, after: enabled, dataClass: item.dataClass };
  });
}
