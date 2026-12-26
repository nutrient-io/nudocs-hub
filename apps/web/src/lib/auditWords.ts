// Audit events in words for the Activity panel: "Alice opened version 2", "claude-code (agent
// for Alice) published version 1", "Bob was denied: not shared". Built from `action`,
// `outcome`, `reason`, `actor`, `agent`, `detail` and (slice 4c) `subject`.

import type { AuditEvent, AuditSubject } from "../api/types";
import { plural } from "./format";

export interface WordingContext {
  /** Version id -> number, from the item's version list. */
  versionNumbers: ReadonlyMap<string, number>;
}

const personName = (p: { name: string; email: string } | null | undefined) =>
  p ? p.name || p.email || "someone" : "someone";

/** Who acted: a person, an agent acting for a person, or the hub itself. */
export function actorWords(e: Pick<AuditEvent, "actor" | "agent">): string {
  if (e.agent) {
    const name = e.agent.name || "an agent";
    return e.actor ? `${name} (agent for ${personName(e.actor)})` : name;
  }
  if (e.actor) return personName(e.actor);
  return "The hub";
}

export function subjectWords(s: AuditSubject | undefined): string {
  if (!s) return "someone";
  if (s.type === "org") return "everyone in the organisation";
  if (s.type === "agent") return `the agent ${s.name}`;
  return s.name || s.email;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * The version a comment event is about, from its version id only: in comment details `number`
 * is the comment's number, not a version's.
 */
function threadVersionWords(e: AuditEvent, ctx: WordingContext): string {
  const n = e.version_id ? ctx.versionNumbers.get(e.version_id) : undefined;
  return n !== undefined ? ` on version ${n}` : "";
}

const commentNumber = (d: Record<string, unknown>) => {
  const n = num(d.number);
  return n !== null ? ` (comment ${n})` : "";
};

function versionWords(e: AuditEvent, ctx: WordingContext): string {
  const fromDetail = num(e.detail.number);
  const n = fromDetail ?? (e.version_id ? ctx.versionNumbers.get(e.version_id) : undefined);
  return n !== undefined && n !== null ? `version ${n}` : "a version";
}

const REASONS: Record<string, string> = {
  no_access: "not shared",
  not_found: "not found",
  insufficient_role: "their role does not allow it",
  token_scope: "the agent token's scopes do not allow it",
  "missing_scope:publish": "the agent token lacks the publish scope",
  "missing_scope:share": "the agent token lacks the share scope",
  not_owner: "only the owner may do this",
  owner_in_person_only: "only the owner, in person, may do this",
  person_only: "only a person, in person, may do this",
  customer_static_only: "customer data is always static",
  cannot_render_static: "the page cannot be shown in static view",
  render_unavailable: "the preview was temporarily unavailable",
  data_class_not_enabled: "that data class is not enabled",
  not_author: "only the comment's author or the item's owner may delete it",
  agent_cannot_edit: "PDF markup is for people, not agents",
  agent_cannot_open_docx_grant: "the Word viewer is for people, not agents",
  agent_cannot_edit_docx: "editing Word documents is for people, not agents",
  viewer_data_class: "this item's data class is not opened in the document viewer",
  rendition_data_class: "this item's data class cannot be sent to that rendition producer",
  // A bridge call refused for a capability (bridge.call).
  not_declared: "this version of the page does not ask for it",
  not_effective: "it is not available for this item",
  not_approved: "the owner has not approved it",
};

/** Why the hub ended a PDF working copy (detail.reason of working_copy.end). */
const WORKING_COPY_END: Record<string, string> = {
  idle_clean: "nobody had it open and it held no unsaved markup",
  stale_clean: "a newer version was published and it held no unsaved markup",
  // A verified move checked what had reached the old document by its last read. A change (a new
  // mark or an edit to one) that reaches it after that read, before the old document is deleted,
  // is missing from the new one, whenever it was made (beside C71).
  rekeyed:
    "someone's access was removed, so it moved to a new document; the markup moved with it, but a change that arrived as the move finished may be missing",
  access_revoked: "someone's access was removed and moving it failed; unsaved markup was lost",
  missing_at_provider: "DWS no longer had it; unsaved markup was lost",
  item_deleted: "the item was deleted",
};

export function reasonWords(reason: string | null): string {
  if (!reason) return "no reason recorded";
  return REASONS[reason] ?? reason.replace(/_/g, " ");
}

/** What the attempt was, for a denial: "open version 2", "change sharing". */
function attemptWords(e: AuditEvent, ctx: WordingContext): string {
  switch (e.action) {
    case "item.open":
      return `open ${versionWords(e, ctx)}`;
    case "item.download":
      return `download ${versionWords(e, ctx)}`;
    case "item.get":
      return "view the item";
    case "version.list":
      return "list the versions";
    case "version.create":
      return "add a version";
    case "version.restore":
      return "restore a version";
    case "grant.set":
    case "grant.remove":
    case "grant.list":
    case "item.link_mode":
      return "change sharing";
    case "item.render_mode":
      return "change whether scripts run";
    case "audit.list":
      return "read the activity";
    case "item.delete":
      return "delete the item";
    case "item.rename":
      return "rename the item";
    case "item.publish":
      return "publish";
    case "comment.create":
      return "comment";
    case "comment.resolve":
      return "resolve a thread";
    case "comment.reopen":
      return "reopen a thread";
    case "comment.edit":
      return "edit a comment";
    case "comment.delete":
      return "delete a comment";
    case "comment.delete_thread":
      return "delete a thread";
    case "comment.list":
      return "read the comments";
    case "comment.wait":
      return "wait for comments";
    case "comment.activity":
      return "check for new comments";
    case "item.edit":
      return "mark up the PDF";
    case "docx_edit.start":
      return "edit the DOCX";
    case "docx_edit.draft":
      return "save a DOCX draft";
    case "docx_edit.end":
      return "finish editing the DOCX";
    case "working_copy.discard":
      return "discard the PDF markup";
    case "working_copy.status":
      return "check on the PDF markup";
    case "version.compare":
      return "compare versions";
    case "rendition.build":
      return "build a rendition";
    case "item.capabilities":
      return "change the page's access";
    case "artifact_file.add":
      return "save a file through the page";
    case "artifact_file.read":
      return str(e.detail?.method) === "files.get" ? "read a file through the page" : "download a file";
    case "artifact_file.delete":
      return "delete a file";
    case "artifact_file.list":
      return "list the files";
    case "bridge.call": {
      // Denied only: detail {method, code, renderId}; a method name is plain text from the hub.
      const m = str(e.detail?.method);
      return m && /^[a-z]+\.[a-z_]+$/.test(m) ? `use “${m}” from the page` : "use something from the page";
    }
    case "bridge.ai_call":
      return "ask an AI model from the page";
    case "slack.ingest":
      return "sync a Slack reply";
    case "approval.request":
      return "request an approval";
    case "approval.decide":
      return "decide an approval";
    case "approval.cancel":
      return "cancel an approval request";
    case "approval.alerts":
      return "manage version alerts";
    case "guest.invite":
      return "create an external guest link";
    case "guest.revoke":
      return "revoke an external guest link";
    case "guest.resume":
      return "resume an external guest link";
    case "guest.open":
      return "open an external guest link";
    case "item.collections":
      return "change this item's collections";
    case "collection.create":
      return "create a collection";
    case "collection.delete":
      return "delete a collection";
    default:
      return e.action;
  }
}

const roleWord = (r: unknown) => (typeof r === "string" ? r : "unknown");

function linkWords(who: string, detail: Record<string, unknown>): string {
  const before = (detail.before ?? {}) as { mode?: unknown; role?: unknown };
  const after = (detail.after ?? {}) as { mode?: unknown; role?: unknown };
  if (after.mode === "organisation") {
    if (before.mode === "organisation") {
      return `${who} changed “anyone at the organisation with the link” from ${roleWord(before.role)} to ${roleWord(after.role)}`;
    }
    return `${who} let anyone at the organisation with the link open it as ${roleWord(after.role)}`;
  }
  return `${who} turned off “anyone at the organisation with the link”`;
}

/** Why a Slack unfurl showed the restricted card; never a title or a channel name. */
const SLACK_UNFURL_REASONS: Record<string, string> = {
  not_found: "the item was not found",
  audience_no_access: "someone in the conversation cannot open it",
  audience_unverified: "someone in the conversation is not a Nutrient person in the workspace",
  audience_unknown: "the conversation's members could not be read",
  audience_too_large: "the conversation has too many members",
  channel_shared: "the conversation is shared outside the workspace",
  channel_public: "the channel is public and the item is not shared with everyone at the organisation",
  data_class: "it is not a working item",
};

/** An unfurl is not something the poster was refused, so it gets its own sentence. */
function slackUnfurlWords(e: AuditEvent): string {
  const who = e.actor ? personName(e.actor) : "Someone";
  if (e.outcome === "allowed") return `${who} posted its link in Slack; the card showed its title`;
  const why = e.reason ? (SLACK_UNFURL_REASONS[e.reason] ?? reasonWords(e.reason)) : "no reason recorded";
  return `${who} posted its link in Slack; the card showed only “restricted” (${why})`;
}

/** Why a side of a comparison had no markup to compare (detail.fromSource and toSource). */
const COMPARE_SIDE_NOT_READ: Record<string, string> = {
  not_recorded: "was not recorded",
  unavailable: "could not be read",
};

/**
 * An allowed comparison: "compared version 1 with version 2", or, when a side had no markup to
 * compare (the answer said it cannot be compared), "tried to compare" and why. The
 * recorded versions' numbers when this page knows them; else no guess.
 */
function compareWords(who: string, d: Record<string, unknown>, ctx: WordingContext): string {
  const numberOf = (id: unknown) => (typeof id === "string" ? ctx.versionNumbers.get(id) : undefined);
  const from = numberOf(d.fromVersionId);
  const to = numberOf(d.toVersionId);
  const known = from !== undefined && to !== undefined;
  // A version compared with itself is one side; with its number unknown, one version, not two.
  const itself = typeof d.fromVersionId === "string" && d.fromVersionId === d.toVersionId;
  const which = known
    ? `version ${from} with version ${to}`
    : itself
      ? "a version with itself"
      : "two versions";
  const sides = [{ n: from, source: d.fromSource }];
  if (!itself) sides.push({ n: to, source: d.toSource });
  const notRead = new Map<string, (number | undefined)[]>();
  for (const s of sides) {
    const why = COMPARE_SIDE_NOT_READ[str(s.source) ?? ""];
    if (why) notRead.set(why, [...(notRead.get(why) ?? []), s.n]);
  }
  if (notRead.size === 0) return `${who} compared ${which}`;
  if (itself && !known) return `${who} tried to compare ${which}; its markup ${[...notRead.keys()][0]}`;
  const parts = [...notRead].map(([why, ns], i) => {
    const whose = known
      ? ns.map((n) => `version ${n}`).join(" and ")
      : ns.length === 2
        ? "both"
        : notRead.size === 2
          ? i === 0
            ? "one"
            : "the other"
          : "one of them";
    return `the markup of ${whose} ${why}`;
  });
  return `${who} tried to compare ${which}; ${parts.join(" and ")}`;
}

/** Capability names as plain words: “state”, “files” and “state”, “a”, “b” and “c”. */
function namesWords(names: readonly string[]): string {
  const q = names.map((n) => `“${n}”`);
  return q.length <= 1 ? (q[0] ?? "") : `${q.slice(0, -1).join(", ")} and ${q[q.length - 1]}`;
}

/** The names of a detail list, or null when it is not a list of strings. */
const namesOf = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((n) => typeof n === "string") ? (v as string[]) : null;

/**
 * An approval or a revocation of the page's capabilities: detail
 * `{approved, revoked, after}`, names only. The hub writes a row also when nothing changed.
 */
function capabilitiesWords(who: string, d: Record<string, unknown>): string {
  const approved = namesOf(d.approved) ?? [];
  const revoked = namesOf(d.revoked) ?? [];
  const after = namesOf(d.after);
  const changed = [
    ...(approved.length > 0 ? [`approved ${namesWords(approved)}`] : []),
    ...(revoked.length > 0 ? [`revoked ${namesWords(revoked)}`] : []),
  ];
  const head =
    changed.length > 0
      ? `${who} ${changed.join(" and ")} for the page`
      : `${who} asked to change the page's access, which was already as asked`;
  if (after === null) return head;
  return after.length > 0
    ? `${head}; approved now: ${namesWords(after)}`
    : `${head}; nothing is approved now`;
}

/** "1 page approval, 3 keys of shared data and 2 stored files": what went with a deleted item, or null. */
function pageDataWords(
  grants: number | null,
  keys: number | null,
  files: number | null = null,
): string | null {
  const parts = [
    ...(grants !== null && grants > 0 ? [plural(grants, "page approval")] : []),
    ...(keys !== null && keys > 0 ? [plural(keys, "key of shared data", "keys of shared data")] : []),
    ...(files !== null && files > 0 ? [plural(files, "stored file")] : []),
  ];
  if (parts.length === 0) return null;
  return parts.length <= 1
    ? (parts[0] ?? null)
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** The sweep's row for a deleted item's leftover page rows (no actor): detail `{counts}`. */
function purgeWords(d: Record<string, unknown>): string {
  const counts = (d.counts ?? {}) as Record<string, unknown>;
  const what = pageDataWords(num(counts.capabilityGrants), num(counts.stateKeys), num(counts.files));
  return what
    ? `The hub removed ${what} the deleted item still had`
    : "The hub removed page data the deleted item still had";
}

/** One stored file named in an `artifact_file.*` audit row, or "a file" when absent. */
function fileNameWords(d: Record<string, unknown>): string {
  const name = str(d.name);
  return name && name.trim().length > 0 ? `file “${name}”` : "a file";
}

/** A page's write to its shared state (`artifact_state.write`): never a key or a value. */
function stateWriteWords(who: string, d: Record<string, unknown>): string {
  switch (d.method) {
    case "state.set":
      return `${who} saved shared data through the page`;
    case "state.incr":
      return `${who} added to a count in the page's shared data`;
    case "state.delete":
      return `${who} removed shared data through the page`;
    default:
      return `${who} changed the page's shared data`;
  }
}

/** A DOCX edit session ending (`docx_edit.end`, all 6 reasons; Section 9.10). */
function docxEditEndWords(
  e: AuditEvent,
  who: string,
  d: Record<string, unknown>,
  ctx: WordingContext,
): string {
  const reason = str(d.reason);
  const savedVersionId = e.version_id ?? str(d.versionId);
  const savedNum = savedVersionId ? ctx.versionNumbers.get(savedVersionId) : undefined;
  const savedSuffix = savedVersionId
    ? savedNum !== undefined
      ? ` (saved as version ${savedNum})`
      : " (saved a new version)"
    : " (no changes saved)";
  const holder = e.subject ? subjectWords(e.subject) : null;

  switch (reason) {
    case "finished":
      return `${who} finished editing the Word document${savedSuffix}`;
    case "expired":
      return holder
        ? `The hub ended ${holder}'s Word editing session after the lease expired${savedSuffix}`
        : `The hub ended a Word editing session after the lease expired${savedSuffix}`;
    case "taken_over":
      return holder
        ? `${who} took over ${holder}'s Word editing session${savedSuffix}`
        : `${who} took over their Word editing session from another tab${savedSuffix}`;
    case "broken":
      return holder
        ? `${who} broke ${holder}'s Word edit lock${savedSuffix}`
        : `${who} broke the Word edit lock${savedSuffix}`;
    case "access_lost":
      return holder
        ? `${who} ended ${holder}'s Word editing session after their editing access was removed${savedSuffix}`
        : `${who} ended a Word editing session after editing access was removed${savedSuffix}`;
    case "item_deleted":
      return holder
        ? `${who} ended ${holder}'s Word editing session because the item was deleted`
        : `${who} ended the Word editing session because the item was deleted`;
    default:
      return `${who} ended the Word editing session`;
  }
}

/** The sweep's row for a deleted item's leftover DOCX edit locks (no actor): detail `{locksDeleted}`. */
function docxPurgeWords(d: Record<string, unknown>): string {
  const locks = num(d.locksDeleted);
  return locks !== null && locks > 0
    ? `The hub removed ${plural(locks, "Word edit lock")} the deleted item still had`
    : "The hub removed Word edit data the deleted item still had";
}

/** A page's call to an AI model (`bridge.ai_call`): model and token count only, never text or secrets. */
function aiCallWords(who: string, d: Record<string, unknown>): string {
  const rawModel = str(d.model);
  const model = rawModel && /^[a-zA-Z0-9._:/-]{1,100}$/.test(rawModel) ? rawModel : null;
  const rawTokens = num(d.totalTokens);
  const tokens = rawTokens !== null && Number.isInteger(rawTokens) && rawTokens >= 0 ? rawTokens : null;
  const target = model ? `the AI model “${model}”` : "an AI model";
  return tokens !== null
    ? `${who} asked ${target} through the page (${plural(tokens, "token")})`
    : `${who} asked ${target} through the page`;
}

const CONNECTOR_SYSTEM_NAMES: Record<string, string> = {
  linear: "Linear",
  github: "GitHub",
};

function connectorLabel(v: unknown): string {
  const s = str(v);
  if (!s) return "an external connector";
  if (Object.hasOwn(CONNECTOR_SYSTEM_NAMES, s)) return CONNECTOR_SYSTEM_NAMES[s] as string;
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(s) ? `“${s}”` : "an external connector";
}

/**
 * A page's read through an external connector (`bridge.connector_read`): uses only
 * `{ system, operation, resultCount }` — never queries, issue titles, descriptions, identifiers, or secrets.
 */
function connectorReadWords(who: string, d: Record<string, unknown>): string {
  const sys = connectorLabel(d.system);
  const rawCount = num(d.resultCount);
  const count = rawCount !== null && Number.isInteger(rawCount) && rawCount >= 0 ? rawCount : null;
  switch (str(d.operation)) {
    case "issue":
      return count === 0
        ? `${who} checked an issue in ${sys} through the page (not found)`
        : `${who} read an issue from ${sys} through the page`;
    case "issues":
      return count !== null
        ? `${who} read issues from ${sys} through the page (${plural(count, "issue")})`
        : `${who} read issues from ${sys} through the page`;
    case "teams":
      return count !== null
        ? `${who} listed teams from ${sys} through the page (${plural(count, "team")})`
        : `${who} listed teams from ${sys} through the page`;
    case "pull":
      return count === 0
        ? `${who} checked a pull request in ${sys} through the page (not found)`
        : `${who} read a pull request from ${sys} through the page`;
    case "pulls":
      return count !== null
        ? `${who} read pull requests from ${sys} through the page (${plural(count, "pull request")})`
        : `${who} read pull requests from ${sys} through the page`;
    case "runs":
      return count !== null
        ? `${who} read workflow runs from ${sys} through the page (${plural(count, "run")})`
        : `${who} read workflow runs from ${sys} through the page`;
    default:
      return count !== null
        ? `${who} read data from ${sys} through the page (${plural(count, "result")})`
        : `${who} read data from ${sys} through the page`;
  }
}
/** One sentence for an audit event. */
export function describeEvent(e: AuditEvent, ctx: WordingContext): string {
  if (e.action === "slack.unfurl") return slackUnfurlWords(e);
  const who = actorWords(e);
  if (e.outcome === "denied") {
    return `${who} was denied: ${reasonWords(e.reason)} (tried to ${attemptWords(e, ctx)})`;
  }
  const d = e.detail ?? {};
  switch (e.action) {
    case "item.publish":
      return `${who} published ${versionWords(e, ctx)}`;
    case "item.rename": {
      const from = str(d.from);
      const to = str(d.to);
      if (from && to && from !== to) return `${who} renamed the item from “${from}” to “${to}”`;
      if (to) return `${who} kept the item title as “${to}”`;
      return `${who} renamed the item`;
    }
    case "version.create": {
      if (d.source === "docx_edit") {
        if (d.overVersion === true) {
          const overId = str(d.overVersionId);
          const overNum = overId ? ctx.versionNumbers.get(overId) : undefined;
          const overLabel = overNum !== undefined ? `over version ${overNum}` : "over a newer version";
          return `${who} saved Word edits as ${versionWords(e, ctx)} ${overLabel}`;
        }
        return `${who} saved Word edits as ${versionWords(e, ctx)}`;
      }
      if (d.source !== "working_copy") return `${who} added ${versionWords(e, ctx)}`;
      // Saved over a newer version: say what it left out. Only rows that recorded the
      // number: older rows copied savedOverVersionId from the request, saved over or not.
      const over = num(d.savedOverVersionNumber);
      if (over === null) return `${who} saved PDF markup as ${versionWords(e, ctx)}`;
      return `${who} saved PDF markup as ${versionWords(e, ctx)} over version ${over}; version ${over}'s changes are not in it`;
    }
    case "docx_edit.start": {
      const replaced = str(d.replacedReason);
      if (replaced === "taken_over") {
        return `${who} took over editing the Word document from ${versionWords(e, ctx)}`;
      }
      if (replaced === "broken") {
        return `${who} broke the edit lock and started editing the Word document from ${versionWords(e, ctx)}`;
      }
      return `${who} started editing the Word document from ${versionWords(e, ctx)}`;
    }
    case "docx_edit.end":
      return docxEditEndWords(e, who, d, ctx);
    case "docx_edit.purge":
      return docxPurgeWords(d);
    case "item.edit":
      if (d.created === true) return `${who} started marking up the PDF from ${versionWords(e, ctx)}`;
      // A session renewed after it expired (the hub checked it followed one of theirs).
      return d.renewal === true ? `${who}'s PDF markup session was renewed` : `${who} opened the PDF markup`;
    case "working_copy.discard":
      return `${who} discarded the PDF markup that had not been saved`;
    case "version.compare":
      return compareWords(who, d, ctx);
    case "working_copy.end": {
      // A re-key whose new document the hub could not check against the old one: it moved,
      // and markup drawn while it moved may not have come with it.
      const why =
        str(d.reason) === "rekeyed" && d.recentMarkupMayBeLost === true
          ? "someone's access was removed, so it moved to a new document; markup drawn during the move may have been lost"
          : (WORKING_COPY_END[str(d.reason) ?? ""] ?? "it was ended");
      return `The hub ended the PDF markup: ${why}`;
    }
    case "version.restore": {
      const from = num(d.restoredFromNumber);
      return from !== null
        ? `${who} restored version ${from} as ${versionWords(e, ctx)}`
        : `${who} restored an earlier version as ${versionWords(e, ctx)}`;
    }
    case "item.open": {
      if (str(d.rendition) === "cover") {
        return d.cached === true
          ? `${who} loaded a thumbnail preview of ${versionWords(e, ctx)}`
          : `${who} loaded a cover preview of ${versionWords(e, ctx)}`;
      }
      const mode = str(d.mode);
      const how = mode === "static" ? " (static view)" : mode === "interactive" ? " (interactive view)" : "";
      return `${who} opened ${versionWords(e, ctx)}${how}`;
    }
    case "item.download":
      return `${who} downloaded ${versionWords(e, ctx)}`;
    case "item.get":
      return `${who} viewed the item's details`;
    case "grant.set": {
      const subject = subjectWords(e.subject);
      const before = str(d.before);
      const after = roleWord(d.after);
      return before
        ? `${who} changed ${subject}'s access from ${before} to ${after}`
        : `${who} shared it with ${subject} as ${after}`;
    }
    case "grant.remove":
      return `${who} removed ${subjectWords(e.subject)}'s access`;
    case "user.invite":
      return `${who} invited ${subjectWords(e.subject)}, who has not signed in yet`;
    case "item.link_mode":
      return linkWords(who, d);
    case "item.render_mode":
      return d.after === true
        ? `${who} allowed scripts for this item (interactive view)`
        : `${who} turned scripts off for this item (static view)`;
    case "item.delete": {
      // The item's capability approvals, shared state and stored files go with it in the same tx.
      const what = pageDataWords(
        num(d.capabilityGrantsRemoved),
        num(d.stateKeysRemoved),
        num(d.filesDeleted),
      );
      return what ? `${who} deleted the item and ${what}` : `${who} deleted the item`;
    }
    case "item.capabilities":
      return capabilitiesWords(who, d);
    case "item.collections": {
      const added = Array.isArray(d.added) ? d.added.length : 0;
      const removed = Array.isArray(d.removed) ? d.removed.length : 0;
      if (added > 0 && removed > 0) {
        return `${who} added ${plural(added, "collection")} and removed ${plural(removed, "collection")}`;
      }
      if (added > 0) return `${who} added this item to ${plural(added, "collection")}`;
      if (removed > 0) return `${who} removed this item from ${plural(removed, "collection")}`;
      return `${who} updated this item's collections`;
    }
    case "collection.create":
      return `${who} created a collection`;
    case "collection.delete":
      return `${who} deleted a collection`;
    case "approval.request":
      return `${who} requested approval on ${versionWords(e, ctx)}`;
    case "approval.decide":
      return d.decision === "approved"
        ? `${who} approved ${versionWords(e, ctx)}`
        : `${who} requested changes on ${versionWords(e, ctx)}`;
    case "approval.cancel":
      return `${who} cancelled an approval request on ${versionWords(e, ctx)}`;
    case "approval.alerts":
      return `${who} managed their version alerts`;
    case "guest.invite":
      return `${who} created an external guest link`;
    case "guest.revoke":
      return `${who} revoked an external guest link`;
    case "guest.resume":
      return `${who} resumed an external guest link for ${versionWords(e, ctx)}`;
    case "guest.open":
      return `An external guest opened ${versionWords(e, ctx)}`;
    case "artifact.purge":
      return purgeWords(d);
    case "artifact_state.write":
      return stateWriteWords(who, d);
    case "artifact_file.add":
      return `${who} saved ${fileNameWords(d)} through the page`;
    case "artifact_file.read":
      return str(d.method) === "files.get"
        ? `${who} read ${fileNameWords(d)} through the page`
        : `${who} downloaded ${fileNameWords(d)}`;
    case "artifact_file.delete":
      return `${who} deleted ${fileNameWords(d)}`;
    case "bridge.viewer_read":
      return e.actor || e.agent
        ? `The page read ${who}'s name and email`
        : "The page read a viewer's name and email";
    case "bridge.ai_call":
      return aiCallWords(who, d);
    case "bridge.connector_read":
      return connectorReadWords(who, d);
    case "rendition.build": {
      const kind = str(d.kind);
      const label =
        kind === "markdown"
          ? "a Markdown rendition"
          : kind === "pdf"
            ? "a PDF snapshot"
            : kind === "cover"
              ? "a cover image"
              : "a rendition";
      const result = str(d.result);
      if (result === "failed" || result === "lost") {
        return `${who} tried to build ${label} for ${versionWords(e, ctx)}`;
      }
      return `${who} built ${label} for ${versionWords(e, ctx)}`;
    }
    case "comment.create": {
      const n = commentNumber(d);
      const fromSlack = d.source === "slack" ? " from Slack" : "";
      if (d.newThread === true) return `${who} started a thread${fromSlack}${threadVersionWords(e, ctx)}${n}`;
      return d.reopened === true
        ? `${who} replied${fromSlack} and reopened a thread${n}`
        : `${who} replied${fromSlack}${n}`;
    }
    case "comment.resolve":
      return d.changed === false
        ? `${who} resolved a thread that was already resolved`
        : `${who} resolved a thread`;
    case "comment.reopen":
      return d.changed === false
        ? `${who} reopened a thread that was already open`
        : `${who} reopened a thread`;
    case "comment.edit":
      return d.changed === false
        ? `${who} saved their comment without changes`
        : `${who} edited their comment${commentNumber(d)}`;
    case "comment.delete_thread":
      return `${who} deleted a comment thread`;
    case "comment.delete": {
      const n = num(d.number);
      const which = n !== null ? `comment ${n}` : "a comment";
      if (d.changed === false) return `${who} deleted ${which}, which was already deleted`;
      // The thread's quote went with its first comment (detail.quoteRemoved, never the text).
      const what = d.quoteRemoved === true ? `${which} and the thread's quoted passage` : which;
      return d.as === "owner" ? `${who} deleted ${what} as the owner` : `${who} deleted their ${what}`;
    }
    case "comment.list": {
      const t = num(d.threads);
      return t !== null ? `${who} read the comments (${plural(t, "thread")})` : `${who} read the comments`;
    }
    case "comment.wait": {
      const c = num(d.comments);
      const t = num(d.threads);
      return c !== null && t !== null
        ? `${who} waited for comments and got ${plural(t, "thread")} with ${plural(c, "comment")}`
        : `${who} waited for comments`;
    }
    default:
      return `${who}: ${e.action}`;
  }
}
