import postgres from "postgres";
import { createHash } from "node:crypto";
import { VercelBlobStore, boundedBytes, parseKey } from "./blob.mjs";
import schema from "../../packages/core/drizzle/0000_init.sql";
import journal from "../../packages/core/drizzle/meta/_journal.json" with { type: "json" };

const hash = createHash("sha256").update(schema).digest("hex");
const [entry] = journal.entries;

class MigrationMismatch extends Error {}

async function migrate() {
  const url = process.env.DATABASE_URL;
  const u = new URL(url);
  if (!["postgresql:", "postgres:"].includes(u.protocol)) throw new Error();
  const db = postgres(url, { max: 1, prepare: false, onnotice: () => {}, connect_timeout: 15 });
  try {
    await db.begin(async (tx) => {
      await tx`SET LOCAL lock_timeout='10s'`;
      await tx`SELECT pg_advisory_xact_lock(hashtext('nhub-vercel-install'))`;
      const [state] = await tx`SELECT to_regclass('drizzle.__drizzle_migrations') AS ledger,
                        (SELECT count(*)::int FROM pg_tables WHERE schemaname='public') AS n`;
      if (state.ledger) {
        const rows = await tx`SELECT hash,created_at::text AS stamp FROM drizzle.__drizzle_migrations`;
        if (
          rows.length !== 1 ||
          rows[0].hash !== hash ||
          rows[0].stamp !== String(entry.when) ||
          state.n !== 47
        )
          throw new MigrationMismatch();
        return;
      }
      if (state.n !== 0) throw new MigrationMismatch();
      await tx`CREATE SCHEMA drizzle`;
      await tx`CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`;
      for (const statement of schema.split("--> statement-breakpoint")) {
        if (statement.trim()) await tx.unsafe(statement);
      }
      await tx`INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES(${hash},${entry.when})`;
    });
  } finally {
    await db.end({ timeout: 5 });
  }
}

async function main() {
  const [cmd, key, ...rest] = process.argv.slice(2);
  if (
    rest.length ||
    journal.entries.length !== 1 ||
    entry.tag !== "0000_init" ||
    hash !== "8988414fa89f5fe4d628a43cbd8e986e1322d64be8212bef61929913507b5831"
  )
    throw new Error();
  if (cmd === "schema" && !key) return process.stdout.write(schema);
  if (cmd === "migrate" && !key) return migrate();
  const store = new VercelBlobStore(process.env.BLOB_READ_WRITE_TOKEN);
  if (cmd === "list" && !key) return process.stdout.write(JSON.stringify(await store.keys()));
  const address = parseKey(key);
  if (cmd === "retire-object") {
    const h = await store.metadata(key);
    if (!h || !h.etag || h.size > 4194304) throw new Error();
    await store.get({ ...address, size: h.size });
    if (!(await store.delete(address, h.etag))) throw new Error();
    return;
  }
  if (cmd === "get") {
    const h = await store.metadata(key);
    if (!h || h.size > 4194304) throw new Error();
    const bytes = await store.get({ ...address, size: h.size });
    return process.stdout.write(bytes);
  }
  if (cmd === "put") {
    const bytes = await boundedBytes(process.stdin);
    if (createHash("sha256").update(bytes).digest("hex") !== address.sha256 || (await store.has(address)))
      throw new Error();
    await store.put(address.namespace, bytes, "application/octet-stream");
    return;
  }
  throw new Error();
}
main().catch((error) => {
  console.error("Vercel data operation failed");
  process.exitCode = 1;
  if (process.argv[2] !== "migrate") return;
  const code = String(error?.code ?? "");
  if (error instanceof MigrationMismatch) process.exitCode = 70;
  else if (["CONNECT_TIMEOUT", "ETIMEDOUT", "57014", "55P03"].includes(code)) process.exitCode = 72;
  else if (/^(08|57P0[123]|CONNECTION_|EPIPE|ECONN|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)/.test(code)) process.exitCode = 71;
  else if (/^[0-9A-Z]{5}$/.test(code)) process.exitCode = 73;
});
