// Who an audit event was about, for the web app's Activity panel. A sharing event records the
// principal as an id (`detail.principalType` + `detail.principalId`, or `detail.userId` on
// `user.invite`); the owner reading the trail needs a name and an email to say "Alice gave
// Bob viewer access". Resolved here, in the caller's organisation only, from the users and
// agents tables. Additive: core's audit view is unchanged.

import { type Db, normalizeId } from "@artifact-hub/core";

export type AuditSubject =
  | { type: "user"; id: string; email: string; name: string }
  | { type: "agent"; id: string; name: string }
  | { type: "org" }
  | null;

interface SubjectRef {
  type: "user" | "agent" | "org";
  id: string | null;
}

/** The principal an event is about, read from its detail; null when it is about none. */
export function subjectRef(
  action: string,
  detail: Record<string, unknown>,
  actorUserId?: string | null,
): SubjectRef | null {
  if (action === "user.invite" && typeof detail.userId === "string")
    return { type: "user", id: detail.userId };
  if (
    action === "docx_edit.end" &&
    typeof detail.holderId === "string" &&
    (normalizeId(detail.holderId, "user") ?? detail.holderId) !== actorUserId
  ) {
    return { type: "user", id: detail.holderId };
  }
  if (action !== "grant.set" && action !== "grant.remove") return null;
  const type = detail.principalType;
  const id = typeof detail.principalId === "string" ? detail.principalId : null;
  if (type === "org") return { type: "org", id };
  if ((type === "user" || type === "agent") && id) return { type, id };
  return null;
}

/** One subject per event, in order. Unknown ids (none expected) resolve to null. */
export async function resolveSubjects(
  db: Db,
  orgId: string,
  events: { action: string; detail: Record<string, unknown>; actorUserId?: string | null }[],
): Promise<AuditSubject[]> {
  const refs = events.map((e) => {
    const ref = subjectRef(e.action, e.detail, e.actorUserId);
    return ref?.id ? { ...ref, id: normalizeId(ref.id, ref.type) } : ref;
  });
  const userIds = [...new Set(refs.flatMap((r) => (r?.type === "user" && r.id ? [r.id] : [])))];
  const agentIds = [...new Set(refs.flatMap((r) => (r?.type === "agent" && r.id ? [r.id] : [])))];
  const sql = db.$client;
  const users = new Map<string, { email: string; name: string }>();
  const agents = new Map<string, string>();
  if (userIds.length > 0) {
    const rows = await sql<{ id: string; email: string; display_name: string }[]>`
      SELECT id, email, display_name FROM users WHERE org_id = ${orgId} AND id IN ${sql(userIds)}`;
    for (const r of rows) users.set(r.id, { email: r.email, name: r.display_name });
  }
  if (agentIds.length > 0) {
    const rows = await sql<{ id: string; name: string }[]>`
      SELECT id, name FROM agents WHERE org_id = ${orgId} AND id IN ${sql(agentIds)}`;
    for (const r of rows) agents.set(r.id, r.name);
  }
  return refs.map((r): AuditSubject => {
    if (!r) return null;
    if (r.type === "org") return { type: "org" };
    if (r.type === "user" && r.id) {
      const u = users.get(r.id);
      return u ? { type: "user", id: r.id, ...u } : null;
    }
    if (r.type === "agent" && r.id) {
      const name = agents.get(r.id);
      return name !== undefined ? { type: "agent", id: r.id, name } : null;
    }
    return null;
  });
}
