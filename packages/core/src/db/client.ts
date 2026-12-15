import { fileURLToPath } from "node:url";
import type { ExtractTablesWithRelations } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import { drizzle, type PostgresJsDatabase, type PostgresJsQueryResultHKT } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Sql } from "postgres";
import { idToUuid, uuidToUlid } from "../ids.js";
import * as schema from "./schema.js";

export type Schema = typeof schema;
export type Db = PostgresJsDatabase<Schema> & { $client: Sql };
/** A database handle or an open transaction. */
export type Executor = PgDatabase<PostgresJsQueryResultHKT, Schema, ExtractTablesWithRelations<Schema>>;

export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

export interface DbHandle {
  db: Db;
  sql: Sql;
  close(): Promise<void>;
}

/**
 * Sees the text of every statement drizzle sends, with its parameters (drizzle's `Logger`). The
 * hub never passes one; the proof's registry check does (apps/hub/test/bridge-symmetry.test.ts).
 */
export interface QueryLogger {
  logQuery(query: string, params: unknown[]): void;
}

/**
 * Opens a pool. Works on a direct connection and through PgBouncer in transaction mode (the
 * mode Fly Managed Postgres' pooler was found in), so nothing may rely on session state:
 * locks are transaction-scoped and no `SET`, `LISTEN` or temporary table outlives a
 * transaction.
 *
 * `prepare: false`: postgres.js otherwise prepares every tagged-template query as a named
 * statement on the server connection that first runs it. Through a transaction-mode pooler
 * the next run may land on another server connection, where that name does not exist, and
 * the query fails ("prepared statement ... does not exist"), unless the pooler tracks
 * prepared statements itself (PgBouncer 1.21+ `max_prepared_statements`), which this project
 * cannot see or pin on Fly. Drizzle's queries are unnamed already; the raw ones (the hub's
 * health check and audit subjects) are not. The cost is one extra round trip for each
 * parameterised raw query. test/pgbouncer.test.ts shows the failure with prepared statements
 * through PgBouncer in transaction mode with `max_prepared_statements = 0`, and that this
 * pool works there.
 *
 * `logger`, when given, is handed to drizzle and sees every statement drizzle sends.
 */
export function connect(url: string, options: { max?: number; logger?: QueryLogger } = {}): DbHandle {
  const sql = postgres(url, {
    max: options.max ?? 10,
    prepare: false,
    onnotice: () => {},
    // postgres.js uses the parameter types inferred by PostgreSQL for Drizzle and raw SQL.
    // Text fields and opaque provider IDs keep their own codecs.
    types: { uuid: { to: 2950, from: [2950], serialize: idToUuid, parse: uuidToUlid } },
  });
  const db = drizzle(sql, { schema, ...(options.logger ? { logger: options.logger } : {}) });
  return { db, sql, close: () => sql.end({ timeout: 5 }) };
}

export async function migrateDatabase(db: Db): Promise<void> {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}
