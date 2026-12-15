import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api";
import { describe, expect, it } from "vitest";
import * as schema from "../src/db/schema.js";
import { createOrg, createUser, searchOrgUsers } from "../src/services/directory.js";
import { useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

describe("Drizzle migration journal & snapshots", () => {
  it("keeps strictly increasing journal indices and timestamps and a coherent latest snapshot", async () => {
    const metaDir = resolve(import.meta.dirname, "../drizzle/meta");
    const journal = JSON.parse(readFileSync(resolve(metaDir, "_journal.json"), "utf8")) as {
      entries: Array<{ idx: number; when: number; tag: string }>;
    };
    expect(journal.entries.length).toBeGreaterThan(0);

    for (let i = 1; i < journal.entries.length; i++) {
      const prev = journal.entries[i - 1] as { idx: number; when: number; tag: string };
      const cur = journal.entries[i] as { idx: number; when: number; tag: string };
      expect(cur.idx, `${cur.tag} idx`).toBe(prev.idx + 1);
      expect(cur.when, `${cur.tag} timestamp must strictly exceed ${prev.tag}`).toBeGreaterThan(prev.when);
    }

    const snapshots = readdirSync(metaDir)
      .filter((f) => /^\d+_snapshot\.json$/.test(f))
      .sort();
    expect(snapshots.length).toBeGreaterThan(0);
    const latestFile = snapshots[snapshots.length - 1] as string;
    const latestSnap = JSON.parse(readFileSync(resolve(metaDir, latestFile), "utf8")) as {
      id: string;
      tables: Record<string, { foreignKeys?: Record<string, { name: string }> }>;
    };
    const nextSnap = await generateDrizzleJson(schema, latestSnap.id);
    const pendingDdl = await generateMigration(latestSnap as never, nextSnap);
    expect(pendingDdl).toEqual([]);

    // Verify deployed PostgreSQL catalog parity for the explicitly named oauth_used_codes FK.
    const snapFkNames = Object.keys(latestSnap.tables["public.oauth_used_codes"]?.foreignKeys ?? {});
    expect(snapFkNames).toContain("oauth_used_codes_org_fk");
    const dbFks = (await t.handle.sql`
      SELECT conname FROM pg_constraint
      WHERE conrelid = 'public.oauth_used_codes'::regclass AND contype = 'f'
    `) as unknown as Array<{ conname: string }>;
    expect(dbFks.map((r) => r.conname)).toEqual(snapFkNames);
  });
});

describe("searchOrgUsers NFKC normalization", () => {
  it("matches fullwidth Unicode display names and surnames past character 80 before SQL filtering", async () => {
    const org = await createOrg(t.db, { name: "NFKC Org" });
    await createUser(t.db, {
      orgId: org.id,
      email: "user-99@example.test",
      displayName: "Ａｌｉｃｅ Ｗｏｎｇ",
    });
    const longName = `${"A".repeat(82)} Zymurgy`;
    await createUser(t.db, {
      orgId: org.id,
      email: "person-100@example.test",
      displayName: longName,
    });

    const matches = await searchOrgUsers(t.db, org.id, "ali", 8);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.email).toBe("user-99@example.test");
    expect(matches[0]?.name).toBe("Ａｌｉｃｅ Ｗｏｎｇ");

    const lateMatches = await searchOrgUsers(t.db, org.id, "zymurgy", 8);
    expect(lateMatches).toHaveLength(1);
    expect(lateMatches[0]?.email).toBe("person-100@example.test");
    expect(lateMatches[0]?.name.length).toBeLessThanOrEqual(80);
  });
});
