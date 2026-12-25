import { createHash } from "node:crypto";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { type Actor, type Principal, RANK, resolveActor } from "../access.js";
import { type AuditAction, actorFields, deny, runAudited, writeAudit } from "../audit.js";
import type { Db, Executor } from "../db/client.js";
import {
  templateSubmissions as queue,
  type TemplateFiles,
  type TemplateStatus,
  versions,
} from "../db/schema.js";
import { ConflictError, CoreError, ForbiddenError, InvalidError, NotFoundError } from "../errors.js";
import { newId } from "../ids.js";
import { requireItem } from "./common.js";
import type { AdminActorVerification } from "./identity.js";
import { verifyActorCredentialTx } from "./sharing.js";

type Submission = typeof queue.$inferSelect;
type Requester = {
  principal: Principal;
  verification: AdminActorVerification;
  reviewer: boolean;
};

// Admin reads and writes must independently recheck the live email against the
// explicit org reviewer list. The browser's feature booleans grant no access.
async function withPerson<T>(
  db: Db,
  who: Requester,
  action: AuditAction,
  run: (tx: Executor, actor: Actor & { userId: string }) => Promise<T>,
) {
  if (who.principal.kind !== "user") throw new ForbiddenError("Sign in as a person to review templates");
  const actor = await resolveActor(db, who.principal);
  if (!actor.userId) throw new ForbiddenError();
  const person = { ...actor, userId: actor.userId };
  try {
    return await runAudited(db, async (tx) => {
      await verifyActorCredentialTx(tx, person, action, [], who.verification);
      return run(tx, person);
    });
  } catch (err) {
    if (err instanceof CoreError) throw err;
    // A database error can include the entire parameter list, including HTML
    // and review notes. Never hand that exception to the request logger.
    throw new Error("Template queue operation failed");
  }
}

const summary = {
  id: queue.id,
  slug: queue.slug,
  version: queue.version,
  digest: queue.digest,
  previousId: queue.previousId,
  createdAt: queue.createdAt,
  status: queue.status,
  reason: queue.reason,
};

type Summary = Pick<Submission, keyof typeof summary>;

function view(row: Summary) {
  return {
    id: row.id,
    slug: row.slug,
    version: row.version,
    digest: row.digest,
    previous_id: row.previousId,
    created_at: row.createdAt.toISOString(),
    status: row.status,
    reason: row.status === "changes-requested" || row.status === "rejected" ? row.reason : null,
  };
}

function visibility(actor: Actor & { userId: string }, reviewer: boolean) {
  return and(
    eq(queue.orgId, actor.orgId),
    reviewer ? ne(queue.ownerId, actor.userId) : eq(queue.ownerId, actor.userId),
  );
}

export function listTemplateSubmissions(db: Db, who: Requester) {
  return withPerson(db, who, "template.read", async (tx, actor) => {
    const rows = await tx
      .select(summary)
      .from(queue)
      .where(visibility(actor, who.reviewer))
      .orderBy(desc(queue.createdAt), desc(queue.id));
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "template.read",
      outcome: "allowed",
      detail: { reviewer: who.reviewer, count: rows.length },
    });
    return rows.map(view);
  });
}

export function getTemplateSubmission(db: Db, who: Requester, id: string) {
  return withPerson(db, who, "template.read", async (tx, actor) => {
    const [row] = await tx
      .select({ ...summary, files: queue.files })
      .from(queue)
      .where(and(visibility(actor, who.reviewer), eq(queue.id, id)));
    if (!row) throw deny(actor, "template.read", new NotFoundError(), "not_found");
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "template.read",
      outcome: "allowed",
      detail: { submissionId: id, reviewer: who.reviewer },
    });
    return { submission: view(row), files: row.files };
  });
}

function submissionDigest(files: TemplateFiles) {
  const hash = createHash("sha256");
  for (const name of ["listing.json", "manifest.json", "preview.png", "template.html"] as const) {
    const bytes = Buffer.from(files[name], name === "preview.png" ? "base64" : "utf8");
    hash.update(`${name}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest("hex");
}

type Candidate = {
  files: TemplateFiles;
  slug: string;
  version: string;
  source?: { item_id: string; version_id: string };
  previous_id?: string;
  rights: true;
  reviewed: true;
};

export function submitTemplate(db: Db, who: Requester, input: Candidate) {
  if (who.reviewer || input.rights !== true || input.reviewed !== true)
    throw new InvalidError("Confirm review and redistribution rights");
  const { slug, version, files, source } = input;
  const digest = submissionDigest(files);
  return withPerson(db, who, "template.submit", async (tx, actor) => {
    // Serialize retries and pending limits for this person only, across Hub instances.
    const key = `template-submit:${actor.userId}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`);
    if (source) {
      const { item } = await requireItem(tx, actor, "template.submit", source.item_id, RANK.owner, {
        lock: true,
      });
      if (item.kind !== "html") throw new InvalidError("Only HTML templates are supported");
      const [revision] = await tx
        .select({ id: versions.id })
        .from(versions)
        .where(
          and(
            eq(versions.orgId, actor.orgId),
            eq(versions.itemId, item.id),
            eq(versions.id, source.version_id),
          ),
        );
      if (!revision) throw new NotFoundError("version");
    }
    const own = visibility(actor, false);
    const previousId = input.previous_id ?? null;
    const [retry] = await tx
      .select(summary)
      .from(queue)
      .where(and(own, eq(queue.digest, digest)));
    if (retry) {
      if (retry.previousId === previousId && retry.status === "pending") return view(retry);
      throw new ConflictError("Review the changed files before resubmitting");
    }
    if (previousId) {
      const [prior] = await tx
        .select(summary)
        .from(queue)
        .where(and(own, eq(queue.id, previousId)));
      if (!prior) throw new NotFoundError();
      if (prior.slug !== slug || (prior.status !== "changes-requested" && prior.status !== "rejected")) {
        throw new ConflictError("Only a returned template with the same slug can be resubmitted");
      }
      const [next] = await tx
        .select({ id: queue.id })
        .from(queue)
        .where(and(own, eq(queue.previousId, previousId)));
      if (next) throw new ConflictError("A revision has already been submitted");
    }
    // A correction may retain the proposed version only when it continues
    // the same unapproved chain. Never create another root for that version.
    const [existing] = await tx
      .select({ id: queue.id })
      .from(queue)
      .where(and(own, eq(queue.slug, slug), eq(queue.version, version)))
      .orderBy(desc(queue.createdAt), desc(queue.id))
      .limit(1);
    if (existing && existing.id !== previousId) {
      throw new ConflictError("Revise the returned submission or choose a new version");
    }
    const pending = await tx
      .select({ slug: queue.slug })
      .from(queue)
      .where(and(own, eq(queue.status, "pending")));
    if (pending.some((entry) => entry.slug === slug))
      throw new ConflictError("This template is already pending");
    if (pending.length >= 10)
      throw new ConflictError("Wait for a review before adding more than 10 pending submissions");
    const [row] = await tx
      .insert(queue)
      .values({
        id: newId("templateSubmission"),
        orgId: actor.orgId,
        ownerId: actor.userId,
        slug,
        version,
        previousId,
        digest,
        files,
      })
      .returning(summary);
    if (!row) throw new Error("Submission was not recorded");
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "template.submit",
      outcome: "allowed",
      detail: { submissionId: row.id, digest, reviewed: true, rights: true },
    });
    return view(row);
  });
}

const checks = ["identity", "rights", "source", "instructions", "accessibility", "isolated-preview"];

type Decision = {
  slug: string;
  version: string;
  digest: string;
  status: Exclude<TemplateStatus, "pending">;
  reviewer: string;
  reason: string;
  checks?: string[];
};

export function decideTemplate(db: Db, who: Requester, id: string, decision: Decision) {
  if (!who.reviewer) throw new ForbiddenError();
  const { status, digest, slug, version, reason } = decision;
  const verified = decision.checks ?? [];
  if (
    status === "approved" &&
    (verified.length !== checks.length || !checks.every((check) => verified.includes(check)))
  ) {
    throw new InvalidError("Confirm all six review checks before approval");
  }
  return withPerson(db, who, "template.decide", async (tx, actor) => {
    const target = and(eq(queue.orgId, actor.orgId), eq(queue.id, id));
    const [current] = await tx
      .select({ ...summary, ownerId: queue.ownerId })
      .from(queue)
      .where(target)
      .for("update");
    if (!current) throw deny(actor, "template.decide", new NotFoundError(), "not_found");
    if (current.ownerId === actor.userId)
      throw deny(actor, "template.decide", new ForbiddenError("Another reviewer is required"), "self_review");
    const publishing = status === "published";
    if (
      current.digest !== digest ||
      current.slug !== slug ||
      current.version !== version ||
      current.status !== (publishing ? "approved" : "pending")
    ) {
      throw new ConflictError("Review the exact submission and its current status first");
    }
    const [row] = await tx
      .update(queue)
      .set(
        publishing
          ? {
              status,
              publisherId: actor.userId,
              publisherRef: decision.reviewer,
              publicationReason: reason,
              publishedAt: new Date(),
            }
          : {
              status,
              reason,
              reviewerId: actor.userId,
              reviewerRef: decision.reviewer,
              reviewChecks: verified,
              reviewedAt: new Date(),
            },
      )
      .where(target)
      .returning(summary);
    if (!row) throw new NotFoundError();
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "template.decide",
      outcome: "allowed",
      detail: { submissionId: id, status, digest },
    });
    return view(row);
  });
}
