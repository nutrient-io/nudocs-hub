import { randomBytes } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { expect, it } from "vitest";
import {
  createGuestInvite,
  hashGuestToken,
  MIGRATIONS_FOLDER,
  migrateDatabase,
  newId,
  resolveGuestAccess,
} from "../src/index.js";
import { createTestDatabase, makeOrg, memoryDeps } from "./helpers.js";

it("upgrades populated guest links and disqualifies an old approval after a cancelled objection", async () => {
  const fresh = await createTestDatabase({ migrate: false });
  const dir = await mkdtemp(join(tmpdir(), "ah-pin-migrations-"));
  try {
    await cp(MIGRATIONS_FOLDER, dir, { recursive: true });
    const path = join(dir, "meta", "_journal.json");
    const journal = JSON.parse(await readFile(path, "utf8")) as { entries: { tag: string }[] };
    journal.entries = journal.entries.filter((entry) =>
      ["0000_init", "0001_template_submissions"].includes(entry.tag),
    );
    await writeFile(path, JSON.stringify(journal));
    await migrate(fresh.db, { migrationsFolder: dir });
    const { sql, db } = fresh;
    const { orgId, owner, first, second } = await makeOrg(db, ["owner", "first", "second"]);
    await sql`INSERT INTO template_submissions (id, org_id, owner_id, slug, version, digest, files)
      VALUES (${newId("templateSubmission")}, ${orgId}, ${owner.userId}, 'before-upgrade', '1.0.0', 'digest', '{}')`;
    const submissions = () => sql`SELECT * FROM template_submissions`;
    const queued = await submissions();
    const item = newId("item");
    const version = newId("version");
    const token = `ahg_${randomBytes(32).toString("base64url")}`;
    await sql`INSERT INTO items (id, org_id, kind, title, owner_user_id)
      VALUES (${item}, ${orgId}, 'html', 'Before migration', ${owner.userId})`;
    await sql`INSERT INTO versions (id, org_id, item_id, number, author_user_id)
      VALUES (${version}, ${orgId}, ${item}, 1, ${owner.userId})`;
    await sql`UPDATE items SET current_version_id = ${version} WHERE id = ${item}`;
    await sql`INSERT INTO guest_invites (id, org_id, item_id, email, token_hash, expires_at, created_by_user_id)
      VALUES (${newId("guestInvite")}, ${orgId}, ${item}, 'guest@example.test', ${hashGuestToken(token)},
              now() + interval '1 day', ${owner.userId})`;
    await sql`INSERT INTO version_approvals
      (id, org_id, item_id, version_id, reviewer_user_id, requested_by_user_id, status, decided_at) VALUES
      (${newId("approval")}, ${orgId}, ${item}, ${version}, ${first.userId}, ${owner.userId}, 'approved', now()),
      (${newId("approval")}, ${orgId}, ${item}, ${version}, ${second.userId}, ${owner.userId}, 'cancelled', now())`;
    await sql`INSERT INTO audit_events (id, org_id, actor_user_id, action, item_id, version_id, outcome, detail)
      VALUES (${newId("audit")}, ${orgId}, ${second.userId}, 'approval.decide', ${item}, ${version},
              'allowed', '{"decision":"changes_requested"}')`;
    const approvals = () => sql`SELECT * FROM version_approvals ORDER BY id`;
    const before = await approvals();
    await migrateDatabase(db);
    expect(await submissions()).toEqual(queued);
    expect(await approvals()).toEqual(before);
    const deps = memoryDeps(db);
    expect(await resolveGuestAccess(deps, token)).toMatchObject({
      item: { versionId: version },
      pinned: false,
      allowDownload: false,
    });
    const issue = () =>
      createGuestInvite(deps, owner, item, { email: "guest@example.test", pinnedVersionId: version });
    await expect(issue()).rejects.toMatchObject({ code: "conflict" });
    await sql`UPDATE version_approvals SET status = 'approved', decided_at = now()
              WHERE reviewer_user_id = ${first.userId}`;
    expect((await issue()).invite.pinnedVersionId).toBe(version);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await fresh.drop();
  }
});
