// `pnpm db:migrate`: applies packages/core/drizzle migrations to DATABASE_URL.
// Exits 0 on success, 1 on any failure (including a missing DATABASE_URL).
import { connect, migrateDatabase } from "../db/client.js";

async function main(): Promise<number> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("db:migrate: DATABASE_URL is not set (see .env.example)");
    return 1;
  }
  let target = "(unparseable URL)";
  try {
    const u = new URL(url);
    target = `${u.hostname}:${u.port || "5432"}${u.pathname}`; // never print credentials
  } catch {}
  const handle = connect(url, { max: 1 });
  try {
    await migrateDatabase(handle.db);
    console.log(`db:migrate: migrations applied to ${target}`);
    return 0;
  } catch (err) {
    console.error(`db:migrate: failed for ${target}: ${(err as Error).message}`);
    return 1;
  } finally {
    await handle.close().catch(() => {});
  }
}

process.exitCode = await main();
