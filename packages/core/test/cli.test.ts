// `pnpm db:migrate` runs src/cli/migrate.ts, which calls the same migrateDatabase the tests use.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createTestDatabase, type TestDatabase } from "./helpers.js";

const coreDir = fileURLToPath(new URL("..", import.meta.url));
const tsx = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
// Every migration in the journal (0000..0003 at the time of writing), so adding one does not need a test edit.
const journalEntries = (
  JSON.parse(readFileSync(new URL("../drizzle/meta/_journal.json", import.meta.url), "utf8")) as {
    entries: unknown[];
  }
).entries.length;

function runMigrate(env: Record<string, string | undefined>) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.DATABASE_URL;
  for (const [k, v] of Object.entries(env)) if (v !== undefined) childEnv[k] = v;
  return spawnSync(tsx, ["src/cli/migrate.ts"], { cwd: coreDir, env: childEnv, encoding: "utf8" });
}

const created: TestDatabase[] = [];
afterAll(async () => {
  for (const d of created) await d.drop();
});

describe("db:migrate CLI", () => {
  it("applies all migrations to an empty DATABASE_URL, is re-runnable, and never prints the password", async () => {
    const empty = await createTestDatabase({ migrate: false });
    created.push(empty);
    const before = await empty.sql`SELECT to_regclass('public.blob_purges') AS t`;
    expect(before[0]?.t).toBeNull();

    const first = runMigrate({ DATABASE_URL: empty.url });
    expect(first.stderr).toBe("");
    expect(first.status).toBe(0);
    expect(first.stdout).toContain("migrations applied");
    expect(first.stdout + first.stderr).not.toContain(new URL(empty.url).password);

    const tables = await empty.sql<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`;
    expect(tables.map((r) => r.table_name)).toEqual(
      expect.arrayContaining(["audit_events", "blob_purges", "items", "versions"]),
    );
    const applied = await empty.sql`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
    expect(journalEntries).toBeGreaterThanOrEqual(1);
    expect(applied[0]?.n).toBe(journalEntries);

    expect(runMigrate({ DATABASE_URL: empty.url }).status).toBe(0);
    const again = await empty.sql`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`;
    expect(again[0]?.n).toBe(journalEntries);
  });

  it("exits non-zero when DATABASE_URL is missing or unreachable", () => {
    const missing = runMigrate({});
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("DATABASE_URL is not set");

    const bad = new URL(
      process.env.TEST_DATABASE_URL ??
        process.env.DATABASE_URL ??
        "postgres://artifact_hub:artifact_hub@127.0.0.1:54329/artifact_hub",
    );
    bad.pathname = "/ah_does_not_exist_db";
    const unreachable = runMigrate({ DATABASE_URL: bad.toString() });
    expect(unreachable.status).toBe(1);
    expect(unreachable.stderr).toContain("db:migrate: failed");
  });
});
