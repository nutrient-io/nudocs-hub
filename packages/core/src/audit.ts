import type { Actor } from "./access.js";
import type { Db, Executor } from "./db/client.js";
import { auditEvents } from "./db/schema.js";
import type { CoreError } from "./errors.js";
import { newId, normalizeId } from "./ids.js";

/** Every action name written to audit_events. Denials use the name of the attempted action. */
export const AUDIT_ACTIONS = [
  "org.create",
  "org.features.update",
  "template.submit",
  "template.read",
  "template.decide",
  "user.create",
  "user.invite", // a user row created by sharing with an email that has never signed in
  "user.sign_in", // written once per person: their first verified sign-in
  "token.create",
  "token.revoke",
  "token.resolve", // written only when a known token is refused (bad secret, expired, revoked)
  "item.publish",
  "item.rename",
  "item.get", // denials always; allowed reads only when the caller asks (getItem opts.audit)
  "item.open",
  "item.download",
  "item.link_mode",
  "item.render_mode", // the owner's per-item interactive opt-in for html
  "item.delete",
  "blob.purge", // written by purgePendingBlobs when a purge completes (no actor)
  "version.create",
  "version.restore",
  "version.list", // written only on denial
  "grant.set",
  "grant.remove",
  "grant.list", // written only on denial
  "audit.list", // written only on denial
  // Comment threads (services/comments.ts). Details hold ids, numbers and counts, never a
  // comment body or a quote.
  "comment.create", // a new thread or a reply
  "comment.resolve",
  "comment.reopen",
  "comment.edit",
  "comment.delete",
  "comment.delete_thread",
  "comment.list", // an explicit read of an item's threads: allowed and denied
  "comment.wait", // denials always; an allowed wait only when it returned feedback
  "comment.activity", // denials only: activity and pin probes read metadata without comment text
  "comment.purge", // written by purgeDeletedItemComments: a deleted item's leftover comments removed (no actor)
  // Slack. Details hold Slack ids and counts, never a title or comment text.
  "slack.unfurl", // one per hub link per link_shared event: allowed (details shown) or denied (restricted card)
  "slack.post", // a post of an item into a Slack channel: allowed, or denied with a reason
  "slack.notify", // one thread reply sent for a comment; detail says whether it carried text
  "slack.redact", // a thread reply replaced because its comment or item was deleted
  "slack.ingest", // an inbound Slack thread reply synced (or refused) as a Hub comment
  "slack.user_bind", // an org admin bound a verified Slack (team_id, user_id) to a Hub user
  "slack.user_unbind", // an org admin removed a Slack (team_id, user_id) binding from a Hub user
  // PDF markup (services/working-copies.ts). No detail holds annotation text.
  "item.edit", // an edit session issued on the item's working copy, and every refusal
  "working_copy.discard", // a person ended a working copy, losing its unsaved markup
  "working_copy.end", // the hub ended one (no actor): idle_clean, stale_clean, rekeyed, access_revoked, missing_at_provider
  "version.compare", // an explicit comparison of two versions' annotation state: allowed and denied
  "working_copy.status", // refusals only: an editor's status poll is not audited when allowed
  // Renditions (services/renditions.ts). Details hold the kind, producer and digests, never text.
  "rendition.build", // a producer attempt (the producer says local or vendor), with its result; denied: data class
  // Bridge capabilities (services/capabilities.ts). Details hold names, never content.
  "item.capabilities", // every allowed approval or revocation call, also one that changed nothing; denied: agent, no access, not owner
  "artifact.purge", // written by purgeDeletedItemPageData: a deleted item's leftover page rows removed (no actor)
  "artifact_state.write", // every allowed state.set and state.incr, and a state.delete that deleted: {method, bytes, renderId}, never a key or a value
  "artifact_file.add", // every allowed files.add: {fileId, name, mediaType, size, sha256, method?, renderId?}
  "artifact_file.read", // every allowed files.get or hub file download: {fileId, name, size, source|method, renderId?}
  "artifact_file.delete", // Hub Files tab file deletion (in person, editor+): {fileId, name, size, sha256, blobPurged}
  "artifact_file.list", // denials only (Hub Files tab list)
  "bridge.call", // denied only: a bridge call refused for access (step 11) or a capability (step 12), once per render and code in a process
  "bridge.viewer_read", // allowed viewer.get, at most once per render in a process: {method, renderId}, zero PII
  "bridge.ai_call", // every allowed ai.ask call: {method, model, promptTokens, completionTokens, totalTokens, renderId}, never prompt/completion text or API key
  "bridge.connector_read", // every allowed external connector read: {method, system, operation, resultCount, renderId}, never issue titles, descriptions, JQL, or credentials
  // Flat library collections.
  "collection.create", // allowed and denied
  "collection.delete", // creator only, in person only
  "item.collections", // adding or removing an item's collections (editor+)
  // CLI device-code login. Details hold deviceCodeId, scopes, never the device secret or token.
  "device_login.approve",
  "device_login.deny",
  // Version approvals / sign-offs. Details hold ids, versionId and decision, never note text.
  "approval.request",
  "approval.decide",
  "approval.cancel",
  "approval.alerts",
  // Invited external guests. Details hold inviteId and counts, never raw guest tokens.
  "guest.invite",
  "guest.revoke",
  "guest.resume",
  "guest.open",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditInput {
  orgId: string;
  actorUserId?: string | null;
  actorAgentId?: string | null;
  action: AuditAction;
  itemId?: string | null;
  versionId?: string | null;
  outcome: "allowed" | "denied";
  reason?: string | null;
  detail?: Record<string, unknown>;
}

/** Render legacy entity references in audit metadata without changing the historical row. */
export function auditDetailWithUlids(detail: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(detail).map(([key, value]) => [
      key,
      key.endsWith("Id") && typeof value === "string" && value.includes("_")
        ? (normalizeId(value) ?? value)
        : value,
    ]),
  );
}

export async function writeAudit(db: Executor, input: AuditInput): Promise<string> {
  const id = newId("audit");
  await db.insert(auditEvents).values({
    id,
    orgId: input.orgId,
    actorUserId: input.actorUserId ?? null,
    actorAgentId: input.actorAgentId ?? null,
    action: input.action,
    itemId: input.itemId ?? null,
    versionId: input.versionId ?? null,
    outcome: input.outcome,
    reason: input.reason ?? null,
    detail: input.detail ?? {},
  });
  return id;
}

/** Audit fields describing who acted. For a delegated agent both the person and the agent are recorded. */
export function actorFields(actor: Actor): Pick<AuditInput, "orgId" | "actorUserId" | "actorAgentId"> {
  return { orgId: actor.orgId, actorUserId: actor.userId, actorAgentId: actor.agentId };
}

/**
 * Thrown inside a transaction to refuse an action. `runAudited` rolls the transaction
 * back, records the denial, and rethrows the public error. There is no state change to
 * share a transaction with, so the denial is committed on its own.
 */
export class Denial extends Error {
  constructor(
    readonly audit: AuditInput,
    readonly publicError: CoreError,
  ) {
    super(publicError.message);
    this.name = "Denial";
  }
}

export function deny(
  actor: Actor,
  action: AuditAction,
  error: CoreError,
  reason: string,
  extra: Pick<AuditInput, "itemId" | "versionId" | "detail"> = {},
): Denial {
  return new Denial({ ...actorFields(actor), action, outcome: "denied", reason, ...extra }, error);
}

export async function runAudited<T>(
  db: Db,
  fn: (tx: Executor) => Promise<T>,
  config?: { isolationLevel?: "read committed" | "repeatable read" | "serializable" },
): Promise<T> {
  try {
    return await db.transaction(async (tx) => fn(tx), config);
  } catch (err) {
    if (err instanceof Denial) {
      await writeAudit(db, err.audit);
      throw err.publicError;
    }
    throw err;
  }
}
