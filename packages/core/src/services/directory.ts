// Organisations and users. Users are created at first sign-in from a verified identity;
// the identity check itself (Cloudflare Access) is outside this package.

import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { writeAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import { orgs, users } from "../db/schema.js";
import { InvalidError } from "../errors.js";
import { newId } from "../ids.js";

export interface Org {
  id: string;
  name: string;
}

export interface User {
  id: string;
  orgId: string;
  email: string;
  displayName: string;
}

export async function createOrg(db: Db, input: { name: string }): Promise<Org> {
  const name = input.name?.trim();
  if (!name) throw new InvalidError("org name is required");
  const id = newId("org");
  await db.transaction(async (tx) => {
    await tx.insert(orgs).values({ id, orgId: id, name });
    await writeAudit(tx, { orgId: id, action: "org.create", outcome: "allowed", detail: { name } });
  });
  return { id, name };
}

/** Emails are stored trimmed and lower-cased; (org, email) is unique. */
export async function createUser(
  db: Db,
  input: { orgId: string; email: string; displayName: string },
): Promise<User> {
  const email = input.email?.trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+$/.test(email)) throw new InvalidError("a valid email is required");
  const displayName = input.displayName?.trim();
  if (!displayName) throw new InvalidError("display name is required");
  const id = newId("user");
  await db.transaction(async (tx) => {
    await tx.insert(users).values({ id, orgId: input.orgId, email, displayName });
    await writeAudit(tx, {
      orgId: input.orgId,
      actorUserId: null,
      action: "user.create",
      outcome: "allowed",
      detail: { userId: id },
    });
  });
  return { id, orgId: input.orgId, email, displayName };
}

export interface DirectoryPerson {
  userId: string;
  email: string;
  name: string;
}

const fold = (s: string) => s.normalize("NFKC").toLowerCase();

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Searches registered users in one organisation by display name or email.
 * Strictly scoped to `orgId`, returns at most `limit` matches, starts-with / word-prefix first.
 */
export async function searchOrgUsers(
  db: Db,
  orgId: string,
  query: string,
  limit = 8,
  allowedEmailDomains?: readonly string[],
): Promise<DirectoryPerson[]> {
  const q = fold(query.trim());
  if (q.length < 2) return [];
  const cap = Math.max(1, Math.min(limit, 50));
  const escaped = escapeLike(q);
  const pattern = `%${escaped}%`;
  const prefixPattern = `${escaped}%`;
  const fullName = sql<string>`btrim(${users.displayName})`;
  const visibleName = sql<string>`left(btrim(${users.displayName}), 80)`;
  const visibleEmail = sql<string>`btrim(${users.email})`;
  const foldedName = sql<string>`lower(normalize(${fullName}, NFKC))`;
  const foldedEmail = sql<string>`lower(normalize(${visibleEmail}, NFKC))`;
  const normalizedDomains =
    allowedEmailDomains && !allowedEmailDomains.includes("*")
      ? allowedEmailDomains.map((d) => d.trim().toLowerCase()).filter(Boolean)
      : null;
  if (normalizedDomains && normalizedDomains.length === 0) return [];
  const domainPred = normalizedDomains
    ? inArray(sql<string>`lower(split_part(${visibleEmail}, '@', 2))`, normalizedDomains)
    : undefined;
  const rows = await db
    .select({ id: users.id, email: visibleEmail, displayName: visibleName, fullDisplayName: fullName })
    .from(users)
    .where(
      and(
        eq(users.orgId, orgId),
        ...(domainPred ? [domainPred] : []),
        or(sql`${foldedEmail} LIKE ${pattern} ESCAPE '\\'`, sql`${foldedName} LIKE ${pattern} ESCAPE '\\'`),
      ),
    )
    .orderBy(
      sql`CASE WHEN ${foldedName} LIKE ${prefixPattern} ESCAPE '\\' OR ${foldedEmail} LIKE ${prefixPattern} ESCAPE '\\' OR EXISTS (SELECT 1 FROM regexp_split_to_table(${foldedName}, '[\\s.\\-_@]+') AS w WHERE w LIKE ${prefixPattern} ESCAPE '\\') OR EXISTS (SELECT 1 FROM regexp_split_to_table(${foldedEmail}, '[\\s.\\-_@]+') AS w WHERE w LIKE ${prefixPattern} ESCAPE '\\') THEN 0 ELSE 1 END`,
      asc(foldedName),
      asc(foldedEmail),
      asc(users.id),
    )
    .limit(cap * 4);

  const ranked = rows
    .map((row) => {
      const email = row.email.toLowerCase();
      const name = row.displayName;
      const fields = [fold(row.fullDisplayName), fold(email)];
      const starts = fields.some(
        (f) => f.startsWith(q) || f.split(/[\s.\-_@]+/).some((w) => w.startsWith(q)),
      );
      return {
        person: { userId: row.id, email, name },
        fullNameFolded: fold(row.fullDisplayName || email),
        rank: starts ? 0 : 1,
      };
    })
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        a.fullNameFolded.localeCompare(b.fullNameFolded) ||
        a.person.email.localeCompare(b.person.email),
    );
  return ranked.slice(0, cap).map((r) => r.person);
}
