// Publishes of identical bytes racing a delete of another item holding those bytes.
import { describe, expect, it } from "vitest";
import type { Db } from "../src/index.js";
import {
  addVersion,
  type CoreDeps,
  deleteItem,
  listItems,
  listVersions,
  publishItem,
  purgePendingBlobs,
  readVersionBytes,
  sha256Hex,
} from "../src/index.js";
import { bytes, fsDeps, makeOrg, s3Store, text, useTestDatabase, VIAS } from "./helpers.js";

// Every case runs on Postgres directly and through PgBouncer in transaction mode.
const dbs = { direct: useTestDatabase(), pgbouncer: useTestDatabase({ via: "pgbouncer" }) } as const;
const ROUNDS = 25;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const PARALLEL_PUBLISHES = 5;

// Filesystem and S3 (docker-compose object store): the race is between the database locks and
// the store's has/put/delete, so it is run against both persistent drivers.
const drivers: [string, (db: Db) => Promise<CoreDeps & { cleanup(): Promise<void> }>][] = [
  ["filesystem", (db) => fsDeps(db)],
  ["s3", async (db) => ({ db, blobs: await s3Store(), cleanup: async () => {} })],
];
const cases = VIAS.flatMap((via) => drivers.map(([name, make]) => [`${name}, ${via}`, via, make] as const));

describe.each(cases)("concurrency (%s)", (_name, via, makeDeps) => {
  const t = dbs[via];
  it(`parallel publishes of identical bytes racing deleteItem never leave a blob row without bytes (${ROUNDS} rounds)`, async () => {
    const deps = await makeDeps(t.db);
    try {
      let survivors = 0;
      for (let round = 0; round < ROUNDS; round++) {
        const w = await makeOrg(t.db, ["alice"]);
        const content = `<p>race round ${round}</p>`;
        const data = bytes(content);
        const victim = await publishItem(deps, w.alice, {
          kind: "html",
          title: `victim ${round}`,
          bytes: data,
          mediaType: "text/html",
        });

        const outcomes = await Promise.allSettled([
          deleteItem(deps, w.alice, victim.item.id),
          ...Array.from({ length: PARALLEL_PUBLISHES }, async (_, i) => {
            // Stagger the racers differently each round so the delete lands before, between
            // and after them (some rounds purge the bytes, others must keep them).
            await sleep(((round * 7 + i * 3) % 6) * 2);
            return publishItem(deps, w.alice, {
              kind: "html",
              title: `racer ${round}.${i}`,
              bytes: data,
              mediaType: "text/html",
            });
          }),
        ]);
        const rejected = outcomes.filter((o) => o.status === "rejected");
        expect(rejected.map((o) => String((o as PromiseRejectedResult).reason))).toEqual([]);

        // Let any purge that lost the race run now, as a background worker would.
        await purgePendingBlobs(deps);

        // Every live item's bytes are readable and verify (get checks digest and size).
        const live = await listItems(deps, w.alice);
        expect(live).toHaveLength(PARALLEL_PUBLISHES);
        for (const it of live) {
          const read = await readVersionBytes(deps, w.alice, it.id, it.currentVersionId as string);
          expect(text(read.bytes)).toBe(content);
        }
        survivors += live.length;

        // No blob row without bytes, and nothing left pending.
        const rows = await t.handle.sql<{ sha256: string; size: number }[]>`
          SELECT sha256, size::int AS size FROM blobs WHERE org_id = ${w.orgId}`;
        expect(rows.map((r) => r.sha256)).toEqual([sha256Hex(data)]);
        for (const r of rows) {
          expect(await deps.blobs.has({ namespace: w.orgId, sha256: r.sha256 })).toBe(true);
          await deps.blobs.get({ namespace: w.orgId, sha256: r.sha256, size: r.size });
        }
        const [pending] = await t.handle.sql`SELECT count(*)::int AS n FROM blob_purges
          WHERE org_id = ${w.orgId} AND completed_at IS NULL`;
        expect(pending?.n).toBe(0);
      }
      expect(survivors).toBe(ROUNDS * PARALLEL_PUBLISHES);
    } finally {
      await deps.cleanup();
    }
  });

  it(`parallel addVersion calls with identical bytes on one item racing deleteItem of another item holding those bytes (${ROUNDS} rounds)`, async () => {
    const deps = await makeDeps(t.db);
    try {
      for (let round = 0; round < ROUNDS; round++) {
        const w = await makeOrg(t.db, ["alice"]);
        const content = `<p>version race round ${round}</p>`;
        const data = bytes(content);
        const victim = await publishItem(deps, w.alice, {
          kind: "html",
          title: `victim ${round}`,
          bytes: data,
          mediaType: "text/html",
        });
        const target = await publishItem(deps, w.alice, {
          kind: "html",
          title: `target ${round}`,
          bytes: bytes(`<p>target ${round}</p>`),
          mediaType: "text/html",
        });

        const outcomes = await Promise.allSettled([
          deleteItem(deps, w.alice, victim.item.id),
          ...Array.from({ length: PARALLEL_PUBLISHES }, async (_, i) => {
            await sleep(((round * 7 + i * 3) % 6) * 2);
            return addVersion(deps, w.alice, target.item.id, { bytes: data, mediaType: "text/html" });
          }),
        ]);
        const rejected = outcomes.filter((o) => o.status === "rejected");
        expect(rejected.map((o) => String((o as PromiseRejectedResult).reason))).toEqual([]);
        await purgePendingBlobs(deps);

        const versions = await listVersions(deps, w.alice, target.item.id);
        expect(versions.map((v) => v.number)).toEqual([1, 2, 3, 4, 5, 6]);
        for (const v of versions.slice(1)) {
          const read = await readVersionBytes(deps, w.alice, target.item.id, v.id);
          expect(text(read.bytes)).toBe(content);
        }
        const rows = await t.handle.sql<{ sha256: string; size: number }[]>`
          SELECT sha256, size::int AS size FROM blobs WHERE org_id = ${w.orgId} ORDER BY sha256`;
        expect(rows.map((r) => r.sha256)).toEqual(
          [sha256Hex(data), sha256Hex(bytes(`<p>target ${round}</p>`))].sort(),
        );
        for (const r of rows) {
          await deps.blobs.get({ namespace: w.orgId, sha256: r.sha256, size: r.size });
        }
        const [left] = await t.handle.sql`SELECT
            (SELECT count(*)::int FROM blob_purges WHERE org_id = ${w.orgId} AND completed_at IS NULL) AS pending,
            (SELECT count(*)::int FROM blob_uploads WHERE org_id = ${w.orgId}) AS uploads`;
        expect(left).toEqual({ pending: 0, uploads: 0 });
      }
    } finally {
      await deps.cleanup();
    }
  });
});
